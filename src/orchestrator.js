// 오케스트레이터: 현황을 읽고 대화하며 작업 분배를 "제안"한다. 제안은 사람이 승인해야만 실행된다.
// 안전 구조: 오케스트레이터 `claude`에는 도구가 없고(--tools ""), 빈 폴더에서 돌며, 출력은 글뿐이다.
// 그 글에서 제안을 뽑아 서버 규칙으로 걸러 저장하고, startRun을 부르는 곳은 사람이 누른 decideIntent(승인) 하나뿐이다.
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fetchRaw, fetchIssue } from './github.js';
import { recommend } from './recommend.js';
import { cleanEnv, mask } from './safety.js';
import { DATA, readJson, serial, atomicWrite } from './store.js';
import { AgentError, MODELS, EFFORTS, startRun, listSessions, getFolder, getWork, limits, assertBudget, registerCostSource } from './agent.js';
import { snapshot, buildPrompt, parseProposal, validateItems } from './orchestrate.js';

const FILE = path.join(DATA, 'orchestrator.json');
const CWD = path.join(DATA, 'orchestrator'); // 빈 폴더: 오케스트레이터는 코드나 설정 파일을 볼 수 없다
const RUN = {
  model: MODELS.includes(process.env.WORKPLACE_ORCH_MODEL) ? process.env.WORKPLACE_ORCH_MODEL : 'sonnet',
  effort: EFFORTS.includes(process.env.WORKPLACE_ORCH_EFFORT) ? process.env.WORKPLACE_ORCH_EFFORT : 'medium',
  reason: '대화·분배 판단은 도구 없이 요약본만 읽고 하므로 추론을 길게 쓸 필요가 없어 중간 수준으로 시작',
};
const BUDGET_USD = process.env.WORKPLACE_ORCH_BUDGET_USD ?? '0.5'; // 한 번 호출의 비용 상한
const TIMEOUT_MS = 180_000;

const read = () => readJson(FILE, { messages: [], intents: [] });
// 읽고-고치고-쓰기를 한 줄로 세운다: 메시지와 승인이 서로를 덮어쓰지 못하게(승인 두 번 클릭도 한 번만 실행)
const update = (fn) => serial(FILE, async () => { const s = await read(); const out = await fn(s); await atomicWrite(FILE, s); return out; });

// 오케스트레이터 호출 비용도 하루 상한에 합친다
registerCostSource(async (since) => (await read()).messages.reduce((sum, m) => sum + (m.at >= since ? m.costUsd ?? 0 : 0), 0));

const byRepo = (items, repo) => items.filter((item) => item.repo?.toLowerCase() === repo.toLowerCase());
const keepRecent = (items, limit) => {
  const totals = new Map();
  return [...items].reverse().filter((item) => {
    const repo = item.repo?.toLowerCase();
    const count = (totals.get(repo) ?? 0) + 1;
    totals.set(repo, count);
    return count <= limit;
  }).reverse();
};

export async function getOrchestrator(repo) {
  const s = await read();
  return { repo, messages: byRepo(s.messages, repo).slice(-50), intents: byRepo(s.intents, repo).slice(-20),
    legacyMessages: s.messages.filter((message) => !message.repo).slice(-50),
    limits: await limits(), model: { model: RUN.model, effort: RUN.effort } };
}

/** `claude -p` 한 번 호출. 도구 없음, 빈 폴더, 호출당 비용 상한. 글과 실제 모델·비용을 돌려준다. */
async function runClaude(prompt) {
  await mkdir(CWD, { recursive: true });
  const isolate = process.env.WORKPLACE_AGENT_FULL_CONFIG ? [] : ['--setting-sources', 'project,local', '--strict-mcp-config'];
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', RUN.model, '--effort', RUN.effort, '--permission-mode', 'plan', '--tools', '', '--max-budget-usd', BUDGET_USD, ...isolate];
  return new Promise((ok, bad) => {
    const child = spawn('claude', args, { cwd: CWD, env: cleanEnv(process.env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buf = '', errText = '', text = '', actualModel = null, costUsd = null, isError = false, timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, TIMEOUT_MS);
    const feed = (l) => {
      let e; try { e = JSON.parse(l); } catch { return; }
      if (e.type === 'system' && e.subtype === 'init') actualModel = e.model;
      else if (e.type === 'result') { text = e.result ?? ''; isError = !!e.is_error; costUsd = e.total_cost_usd ?? null; actualModel ??= Object.keys(e.modelUsage ?? {})[0] ?? null; }
    };
    child.stdout.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); lines.forEach(feed); });
    child.stderr.on('data', (d) => { errText = (errText + d).slice(-800); });
    child.stdin.on('error', (e) => { errText ||= e.message; });
    child.on('error', (e) => { errText = e.code === 'ENOENT' ? '`claude` 명령을 찾을 수 없습니다.' : e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf.trim()) feed(buf);
      if (timedOut) return bad(new AgentError('오케스트레이터가 시간 안에 답하지 못했습니다.', 504));
      if (code !== 0 || isError || !text.trim()) return bad(new AgentError(`오케스트레이터 호출에 실패했습니다: ${mask(errText.trim() || text || `종료 코드 ${code}`)}`, 502));
      ok({ text: mask(text), actualModel, costUsd });
    });
    child.stdin.end(prompt);
  });
}

let thinking = false; // 한 번에 한 호출만

/** 사용자 메시지 -> 오케스트레이터 답변(+ 있으면 검증을 통과한 제안). 제안은 저장만 하고 아무것도 시작하지 않는다. */
export async function sendMessage({ repo, text }) {
  const message = String(text ?? '').trim();
  if (!message) throw new AgentError('보낼 내용을 입력하세요.');
  if (message.length > 2000) throw new AgentError('메시지는 2000자 이하로 써 주세요.');
  if (thinking) throw new AgentError('오케스트레이터가 아직 답하는 중입니다.', 409);
  thinking = true;
  try {
    await assertBudget();
    const [raw, { sessions }, lim, folder] = await Promise.all([fetchRaw(repo), listSessions(), limits(), getFolder(repo)]);
    const readyPlans = new Map(sessions.filter((s) => s.repo === repo && !s.workId && s.planRunId).map((s) => [s.number, s.planRunId]));
    const implementation = recommend(raw).queue.filter((q) => q.state === 'ready' && !q.unclear.length && readyPlans.has(q.number)).slice(0, 20);
    raw.active = sessions.filter((s) => s.repo === repo && s.stage !== 'done' && s.stage !== 'new').map((s) => s.number);
    const rec = recommend(raw);
    const snap = snapshot({ repo, rec, sessions: byRepo(sessions, repo), limits: lim, implementation });
    const state = await read();
    const out = await runClaude(buildPrompt({ snap, history: byRepo(state.messages, repo), message, run: RUN, models: MODELS, efforts: EFFORTS }));
    const { reply, proposal, parseError } = parseProposal(out.text);

    let intent = null;
    const notes = [];
    if (parseError) notes.push('제안 블록을 읽지 못해 제안으로 만들지 않았습니다.');
    if (proposal) {
      // 로컬 폴더가 없으면 시작할 수 없으므로 자리를 0으로 보고 걸러낸다
      const implementing = proposal.kind === 'implement';
      const v = validateItems(proposal.items, { queue: implementing ? implementation : rec.queue, free: folder ? lim.free : 0, models: MODELS, efforts: EFFORTS });
      if (implementing) {
        const items = await Promise.all(v.accepted.map(async (item) => {
          const work = await getWork(repo, item.issue);
          if (work.summary.planRunId === readyPlans.get(item.issue)) return { ...item, plan: work.plan };
          v.rejected.push({ issue: item.issue, why: '그 사이 계획이 바뀌었거나 작업이 시작됨' });
          return null;
        }));
        v.accepted = items.filter(Boolean);
      }
      if (!folder) notes.push(`${repo}의 로컬 폴더가 연결되어 있지 않아 시작할 수 없습니다. 이슈를 열어 폴더를 먼저 연결하세요.`);
      if (v.rejected.length) notes.push(`서버 규칙으로 걸러진 항목: ${v.rejected.map((r) => `#${r.issue ?? '?'} (${r.why})`).join(', ')}`);
      if (v.accepted.length) {
        intent = { id: randomUUID(), createdAt: new Date().toISOString(), status: 'proposed', repo, kind: proposal.kind, reason: proposal.reason, items: v.accepted, rejected: v.rejected,
          source: { requestedModel: RUN.model, actualModel: out.actualModel, costUsd: out.costUsd } };
      }
    }
    const now = new Date().toISOString();
    const user = { id: randomUUID(), role: 'user', repo, text: message, at: now };
    const bot = { id: randomUUID(), role: 'assistant', repo, text: reply || '(응답 없음)', at: now, model: { requested: RUN.model, actual: out.actualModel }, costUsd: out.costUsd, intentId: intent?.id ?? null, notes };
    await update((s) => {
      s.messages.push(user, bot);
      if (intent) s.intents.push(intent);
      s.messages = keepRecent(s.messages, 200);
      s.intents = keepRecent(s.intents, 50);
    });
    return { message: bot, intent };
  } finally { thinking = false; }
}

/**
 * 제안 승인/거부. 승인해야만 startRun이 불린다.
 * - 이미 처리된 제안은 409(두 번 눌러도 한 번만 실행)
 * - 승인 시점에 이슈 상태를 다시 확인한다(그 사이 실행 기록이 생겼으면 건너뜀)
 * - 항목 하나가 실패해도 나머지는 진행하고 결과를 남긴다
 */
export async function decideIntent(id, action, selected) {
  if (action !== 'approve' && action !== 'reject') throw new AgentError('알 수 없는 동작입니다.');
  return update(async (s) => {
    const intent = s.intents.find((i) => i.id === id);
    if (!intent) throw new AgentError('제안을 찾을 수 없습니다.', 404);
    if (intent.status !== 'proposed') throw new AgentError(`이미 처리된 제안입니다(${intent.status}).`, 409);
    intent.decidedAt = new Date().toISOString();
    if (action === 'reject') { intent.status = 'rejected'; return intent; }
    const kind = intent.kind ?? 'plan';
    if (kind === 'implement' && (!Array.isArray(selected) || !selected.some((n) => intent.items.some((it) => it.issue === n)))) {
      throw new AgentError('구현할 이슈를 하나 이상 선택하세요.');
    }
    const pick = Array.isArray(selected) ? new Set(kind === 'implement' ? selected : selected.map(Number)) : null;
    const ready = kind === 'implement' ? new Set(recommend(await fetchRaw(intent.repo)).queue
      .filter((q) => q.state === 'ready' && !q.unclear.length).map((q) => q.number)) : null;
    intent.results = [];
    for (const it of intent.items) {
      if (pick && !pick.has(it.issue)) { intent.results.push({ issue: it.issue, skipped: '선택하지 않음' }); continue; }
      try {
        const work = await getWork(intent.repo, it.issue);
        if (kind === 'plan' && work.runs.length) throw new AgentError('그 사이 이 이슈에 실행 기록이 생겨 건너뜀', 409);
        if (kind === 'implement') {
          if (!ready.has(it.issue)) throw new AgentError('현재 구현을 시작할 수 없는 이슈입니다.', 409);
          if (!it.plan?.runId || work.summary.planRunId !== it.plan.runId) throw new AgentError('계획이나 작업 상태가 바뀌었습니다. 새 제안을 요청하세요.', 409);
        }
        const issue = await fetchIssue(intent.repo, it.issue);
        if (kind === 'implement' && issue.state !== 'open') throw new AgentError('이 이슈가 닫혀 건너뜁니다.', 409);
        const r = await startRun({ repo: intent.repo, issue, kind, planRunId: it.plan?.runId, model: it.model, effort: it.effort, reason: `${it.reason} (오케스트레이터 제안, 사용자 승인)`, text: '', intentId: intent.id });
        intent.results.push({ issue: it.issue, runId: r.id });
      } catch (e) { intent.results.push({ issue: it.issue, error: e.message }); }
    }
    intent.status = 'applied';
    return intent;
  });
}
