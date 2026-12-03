import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fetchRaw, fetchProject, fetchIssue, parseRepo, GitHubError } from './src/github.js';
import { recommend } from './src/recommend.js';
import { AgentError, MODELS, EFFORTS, PROVIDERS, connectedProjects, createWorkstream, startChat, renameWorkstream, forkWorkstream, assertChatIdle, listWorktreeCleanup, cleanupWorktree, rerunWorkTests, TEST_PROFILES, testProfiles, setTestProfile, retryInCodex, getWork, getRun, listSessions, setFolder, setCheck, confirm, startRun, stopRun, recoverOrphans, shutdown } from './src/agent.js';
import { DATA, readJson as readStore, atomicWrite, serial } from './src/store.js';
import { sidebarKey, readSidebar, changeSidebar } from './src/chat-sidebar.js';
import { getOrchestrator, getChatFeedback, sendMessage, decideIntent, decideFeedback, setFeedbackEnabled, processFeedback, stopOrchestrator } from './src/orchestrator.js';

const PORT = process.env.PORT ?? 4177;
const DEFAULT_REPO = process.env.WORKPLACE_REPO ?? 'donghyunwoo1222/project_manager';
const catalog = path.join(DATA, 'project-catalog.json');
const samples = JSON.parse(await readFile(new URL('./fixtures/sample.json', import.meta.url)));

const send = (res, status, body, type = 'application/json; charset=utf-8') => {
  // 다른 사이트가 이 화면을 iframe에 넣어 클릭을 유도(클릭재킹)하지 못하게 하고, 형식 추측을 막는다
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'", 'x-content-type-options': 'nosniff' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const fail = (res, status, kind, message) => send(res, status, { error: { kind, message } });
const answers = (q) => Object.fromEntries([...q.getAll('free').map((n) => [n, 'free']), ...q.getAll('wait').map((n) => [n, 'wait'])]);
const readJson = (req) => new Promise((ok, bad) => {
  let s = '';
  req.on('data', (c) => { s += c; if (s.length > 1e6) { bad(new AgentError('요청이 너무 큽니다.', 413)); req.destroy(); } });
  req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch { bad(new AgentError('JSON 형식이 아닙니다.')); } });
});
const workstreamId = (value) => {
  if (value == null) return undefined;
  if (typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) return value;
  throw new AgentError('작업 분기 ID가 올바르지 않습니다.');
};
const issueNo = (v) => (/^\d{1,9}$/.test(String(v)) ? +v : null);

// 에이전트/폴더 API. 파일을 바꾸는 요청이라 같은 출처의 JSON 요청만 받는다.
async function post(req, res, url) {
  if (!req.headers['content-type']?.startsWith('application/json') || (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)) return fail(res, 403, 'origin', 'forbidden');
  const b = await readJson(req);
  const stop = /^\/api\/runs\/([\w-]+)\/stop$/.exec(url.pathname);
  if (stop) { stopRun(stop[1]); return send(res, 200, { ok: true }); }
  // 오케스트레이터 제안의 승인/거부: 사람이 누른 요청만 이 경로로 온다(오케스트레이터에는 도구가 없어 이 API를 부를 수 없다)
  const intent = /^\/api\/intents\/([\w-]+)\/(approve|reject)$/.exec(url.pathname);
  if (intent) return send(res, 200, await decideIntent(intent[1], intent[2], b.selected));
  if (url.pathname === '/api/chat-sidebar' && b.action === 'create-section') return send(res, 201, await changeSidebar(null, b.action, b));
  const repo = parseRepo(b.repo);
  if (!repo) return fail(res, 400, 'bad-repo', '저장소 형식이 올바르지 않습니다.');
  if (url.pathname === '/api/worktrees/cleanup') {
    return send(res, 200, await cleanupWorktree(repo, b.branch, (await readSidebar()).chats));
  }
  if (url.pathname === '/api/test-profile') return send(res, 200, { profile: await setTestProfile(repo, b.profile) });
  if (url.pathname === '/api/projects') {
    const project = await fetchProject(repo);
    await serial(catalog, async () => {
      const saved = await readStore(catalog, []);
      if (saved.some((name) => name.toLowerCase() === project.repo.toLowerCase())) return;
      await atomicWrite(catalog, [...saved, project.repo]);
    });
    return send(res, 201, { repo: project.repo });
  }
  if (url.pathname === '/api/orchestrator/messages') return send(res, 200, await sendMessage({ repo, text: b.text }));
  if (url.pathname === '/api/orchestrator/feedback-settings') return send(res, 200, await setFeedbackEnabled(repo, b.enabled));
  const feedback = /^\/api\/orchestrator\/feedback\/([a-f0-9-]{36})\/(approve|reject|retry)$/.exec(url.pathname);
  if (feedback) return send(res, 200, await decideFeedback(repo, feedback[1], feedback[2]));
  const workId = workstreamId(b.workId);
  if (url.pathname === '/api/workstreams') {
    const n = issueNo(b.issue);
    if (!n) return fail(res, 400, 'bad-issue', '이슈 번호가 올바르지 않습니다.');
    const issue = await fetchIssue(repo, n);
    const result = b.message === undefined ? await createWorkstream(repo, issue, b.name, b.scope)
      : await startChat(repo, issue, b.message, workId);
    return send(res, 201, result);
  }
  if (url.pathname === '/api/chat-sidebar' || url.pathname === '/api/workstreams/fork') {
    const n = issueNo(b.issue);
    if (!n) return fail(res, 400, 'bad-issue', '이슈 번호가 올바르지 않습니다.');
    if (url.pathname === '/api/workstreams/fork') {
      const name = (await readSidebar()).chats[sidebarKey(repo, n, workId)]?.name;
      return send(res, 201, await forkWorkstream(repo, await fetchIssue(repo, n), workId, name));
    }
    if (b.action === 'archive' || b.action === 'delete') await assertChatIdle(repo, n, workId);
    return send(res, 200, await changeSidebar(sidebarKey(repo, n, workId), b.action, b));
  }
  if (url.pathname === '/api/workstreams/rename') {
    const n = issueNo(b.issue);
    if (!n) return fail(res, 400, 'bad-issue', '이슈 번호가 올바르지 않습니다.');
    return send(res, 200, await renameWorkstream(repo, n, workId, b.name));
  }
  if (url.pathname === '/api/check' || url.pathname === '/api/confirm') {
    const n = issueNo(b.issue);
    if (!n) return fail(res, 400, 'bad-issue', '이슈 번호가 올바르지 않습니다.');
    if (url.pathname === '/api/check') await setCheck(repo, n, String(b.text ?? ''), b.done, workId);
    else await confirm(repo, n, workId);
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/api/folder') return send(res, 200, { folder: await setFolder(repo, b.folder) });
  const retest = /^\/api\/runs\/([\w-]+)\/tests$/.exec(url.pathname);
  if (retest) {
    const n = issueNo(b.issue);
    if (!n) return fail(res, 400, 'bad-issue', '이슈 번호가 올바르지 않습니다.');
    return send(res, 202, await rerunWorkTests(repo, n, workId, retest[1]));
  }
  const retry = /^\/api\/runs\/([\w-]+)\/retry-in-codex$/.exec(url.pathname);
  if (retry) {
    const n = issueNo(b.issue);
    if (!n || typeof b.snapshot !== 'string' || !/^[a-f0-9]{64}$/.test(b.snapshot)) {
      return fail(res, 400, 'bad-request', '이슈 번호와 확인한 작업 상태가 필요합니다.');
    }
    return send(res, 202, await retryInCodex(repo, await fetchIssue(repo, n), retry[1], b.snapshot, workId));
  }
  if (url.pathname === '/api/runs') {
    const n = issueNo(b.issue);
    if (!n) return fail(res, 400, 'bad-issue', '이슈 번호가 올바르지 않습니다.');
    const followupApproval = b.kind === 'followup' && (b.verifyRunId !== undefined || b.workRunId !== undefined)
      ? { verifyRunId: b.verifyRunId, workRunId: b.workRunId } : null;
    if (followupApproval && ![b.verifyRunId, b.workRunId].every((id) => typeof id === 'string' && /^[\w-]+$/.test(id))) {
      throw new AgentError('확인한 검증과 작업 실행 ID를 보내세요.');
    }
    const run = await startRun({ repo, issue: await fetchIssue(repo, n), kind: b.kind, provider: b.provider, model: b.model, effort: b.effort,
      reason: followupApproval ? '검증 결과에서 사용자 승인한 미충족 기준을 보완' : b.reason, text: b.text, planRunId: b.planRunId, followupApproval, workId, firstPlan: b.firstPlan === true });
    return send(res, 202, run);
  }
  return fail(res, 404, 'not-found', 'not found');
}

await recoverOrphans(); // 시작할 때: 이전 서버가 갑자기 꺼지며 남긴 claude 프로세스 정리, 예전 기록의 로그를 파일로 이전

const server = http.createServer(async (req, res) => {
  // DNS rebinding으로 다른 사이트가 내 gh 토큰·로컬 폴더에 접근하지 못하게 Host를 제한한다
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) return fail(res, 403, 'host', 'forbidden');
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'POST') return await post(req, res, url);
    if (req.method !== 'GET') return fail(res, 405, 'method', 'GET/POST only');
    if (url.pathname === '/') return send(res, 200, await readFile(new URL('./public/index.html', import.meta.url), 'utf8'), 'text/html; charset=utf-8');
    const q = url.searchParams;

    if (url.pathname === '/api/projects') {
      const [saved, connected, profiles] = await Promise.all([readStore(catalog, []), connectedProjects(), testProfiles()]);
      const names = [parseRepo(q.get('current')), parseRepo(DEFAULT_REPO), ...saved, ...connected].filter(Boolean);
      const projects = [...new Map(names.map((name) => [name.toLowerCase(), name])).values()]
        .map((repo) => ({ repo, profile: profiles[repo.toLowerCase()] ?? 'package', connected: connected.some((name) => name.toLowerCase() === repo.toLowerCase()) }));
      return send(res, 200, { projects, testProfiles: TEST_PROFILES });
    }
    if (url.pathname === '/api/chat-sidebar') return send(res, 200, await readSidebar());
    if (url.pathname === '/api/sessions') return send(res, 200, await listSessions());
    if (url.pathname === '/api/worktrees/cleanup') {
      const repo = parseRepo(q.get('repo'));
      if (!repo) return fail(res, 400, 'bad-repo', '저장소 형식이 올바르지 않습니다.');
      return send(res, 200, await listWorktreeCleanup(repo, (await readSidebar()).chats));
    }
    if (url.pathname === '/api/providers') return send(res, 200, { providers: PROVIDERS });
    if (url.pathname === '/api/orchestrator') {
      const repo = parseRepo(q.get('repo') || DEFAULT_REPO);
      if (!repo) return fail(res, 400, 'bad-repo', '저장소 형식이 올바르지 않습니다.');
      if (q.has('issue')) {
        const issue = issueNo(q.get('issue'));
        if (!issue) return fail(res, 400, 'bad-request', '이슈 번호가 올바르지 않습니다.');
        return send(res, 200, { report: await getChatFeedback(repo, issue, workstreamId(q.get('workId'))) });
      }
      return send(res, 200, await getOrchestrator(repo));
    }
    if (url.pathname === '/api/work') { // 이슈별 저장 기록 + 연결된 로컬 폴더
      const repo = parseRepo(q.get('repo'));
      const n = issueNo(q.get('issue'));
      if (!repo || !n) return fail(res, 400, 'bad-request', 'repo와 issue가 필요합니다.');
      return send(res, 200, { ...(await getWork(repo, n, workstreamId(q.get('workId')))), models: MODELS, efforts: EFFORTS, providers: PROVIDERS });
    }
    const run = /^\/api\/runs\/([\w-]+)$/.exec(url.pathname);
    if (run) {
      const repo = parseRepo(q.get('repo'));
      const n = issueNo(q.get('issue'));
      if (!repo || !n) return fail(res, 400, 'bad-request', 'repo와 issue가 필요합니다.');
      return send(res, 200, await getRun(repo, n, run[1], q.get('log') === '1', workstreamId(q.get('workId'))));
    }
    if (url.pathname !== '/api/recommend' && url.pathname !== '/api/project') return fail(res, 404, 'not-found', 'not found');

    const sample = q.get('sample');
    let repo;
    if (sample) {
      if (!Object.hasOwn(samples, sample)) return fail(res, 404, 'no-sample', `예시 데이터 없음: ${sample}`);
    } else {
      repo = parseRepo(q.get('repo') || DEFAULT_REPO);
      if (!repo) return fail(res, 400, 'bad-repo', 'GitHub 저장소 링크(https://github.com/owner/name) 또는 owner/name 형식으로 입력하세요.');
    }
    if (url.pathname === '/api/project') return send(res, 200, { ...(sample ? samples[sample].project : await fetchProject(repo)), sample: sample || null });
    const raw = sample ? structuredClone(samples[sample]) : await fetchRaw(repo);
    if (!sample) raw.active = (await listSessions()).sessions.filter((s) => s.repo === repo && s.stage !== 'done' && s.stage !== 'new').map((s) => s.number);
    send(res, 200, { ...recommend(raw, answers(q)), sample: sample || null, fetchedAt: new Date().toISOString() });
  } catch (e) {
    if (e instanceof GitHubError) return fail(res, 502, e.kind, e.message);
    if (e instanceof AgentError) return fail(res, e.status, 'agent', e.message);
    console.error(e);
    fail(res, 500, 'internal', '서버 내부 오류');
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`Workplace: http://localhost:${PORT}`));
const feedbackTimer = setInterval(processFeedback, 4000).unref();

// 끌 때: 띄워 둔 claude를 모두 종료하고 그 실행을 '중지됨'으로 저장한다
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.once(sig, async () => {
    clearInterval(feedbackTimer);
    stopOrchestrator();
    await shutdown().catch(() => {});
    process.exit(0);
  });
}
