// Pure logic: GitHub 이슈/PR -> 다음 이슈 추천. 네트워크 접근 없음.
const KEYWORD = /(?:blocked by|depends on|선행(?:\s*(?:이슈|작업))?|의존)(?:[\s,:：*-]|와|과|및|and|&|#\d+)*/gi;
const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*((?:#\d+(?:\s*,\s*|\s+and\s+)?)+)/gi;
const WORDS = { critical: 0, 긴급: 0, high: 1, 높음: 1, medium: 2, 중간: 2, low: 3, 낮음: 3 };
const KEYS = ['우선순위', '다른 이슈의 선행 여부', '마일스톤 기한', '번호'];

const nums = (s) => [...s.matchAll(/#?(\d+)/g)].map((m) => +m[1]);

/** 본문에서 "선행: #3", "Blocked by #3" 같은 선행 이슈 번호를 뽑는다. */
export const textRefs = (body = '') => [...new Set([...(body ?? '').matchAll(KEYWORD)].flatMap((m) => nums(m[0])))];

/** PR이 닫는 이슈 번호: Closes #N 키워드 + issue-N / N-slug 브랜치명. */
const closes = (p) => {
  const found = [...`${p.title}\n${p.body ?? ''}`.matchAll(CLOSING)].flatMap((m) => nums(m[1]));
  const branch = /(?:^|\/)(?:issue-)?(\d+)(?:-|$)/.exec(p.head?.ref ?? '');
  return [...new Set(branch ? [...found, +branch[1]] : found)];
};

/** P0~P3, priority: high, 우선순위: 높음 등. 낮을수록 급함. */
const priority = (labels) => {
  let best = null;
  for (const { name } of labels) {
    const m = /^(?:p([0-3])|(?:priority|우선순위)[\s:/_-]*(\S+))$/i.exec(name.trim());
    const v = m && (m[1] !== undefined ? +m[1] : /^[0-3]$/.test(m[2]) ? +m[2] : WORDS[m[2].toLowerCase()]);
    if (v !== undefined && v !== null && (!best || v < best.v)) best = { v, name };
  }
  return best;
};

const key = (i) => [i.prio, -i.blocking.length, i.due ?? Infinity, i.number];
const diff = (a, b) => key(a).findIndex((v, k) => v !== key(b)[k]);
const cmp = (a, b) => { const k = diff(a, b); return k < 0 ? 0 : key(a)[k] < key(b)[k] ? -1 : 1; };
const list = (ns) => ns.map((n) => `#${n}`).join(', ');

/**
 * @param raw {repo, issues, pulls, known} — GitHub REST 응답(열린 이슈/PR). known: 목록에 없는 참조 번호의 확인 결과 {번호: 'closed'|'missing'}
 * @param assume {번호: 'free'|'wait'} — 사용자가 "확인 불가" 참조에 답한 내용
 */
export function recommend({ repo, issues, pulls, known = {}, active: activeList = [] }, assume = {}) {
  const active = new Set(activeList); // 이미 Workplace 세션이 맡고 있는 이슈 번호
  const url = (kind, n) => `https://github.com/${repo}/${kind}/${n}`;
  const openIssue = new Map(issues.map((i) => [i.number, i]));
  const openPr = new Map(pulls.map((p) => [p.number, p]));
  const prsFor = new Map();
  for (const p of pulls) for (const n of closes(p)) prsFor.set(n, [...(prsFor.get(n) ?? []), p]);
  const prNote = (p) => (p.draft ? `PR #${p.number} (draft) 진행 중` : `PR #${p.number} 검토·머지 대기`);
  const blocks = new Map();

  const items = issues.map((i) => {
    const prs = prsFor.get(i.number) ?? [];
    let waiting = [];
    const unclear = [];
    for (const n of new Set([...(i._blockedBy ?? []), ...textRefs(i.body)])) {
      if (n === i.number) continue;
      const bi = openIssue.get(n);
      const bp = openPr.get(n);
      if (bi) {
        waiting.push({ number: n, title: bi.title, url: url('issues', n), note: (prsFor.get(n) ?? []).map(prNote).join(', ') || '아직 열려 있음' });
        blocks.set(n, [...(blocks.get(n) ?? []), i.number]);
      } else if (bp) waiting.push({ number: n, title: bp.title, url: url('pull', n), note: prNote(bp) });
      else if (known[n] === 'missing') {
        if (assume[n] === 'wait') waiting.push({ number: n, note: '확인할 수 없는 참조 — 사용자가 "대기"로 답함' });
        else if (assume[n] !== 'free') unclear.push(n);
      }
    }
    if (i.labels.some((l) => l.name.toLowerCase() === 'blocked')) waiting.push({ note: '`blocked` 라벨이 붙어 있음' });
    if (prs.length) {
      waiting = prs.map((p) => ({ number: p.number, title: p.title, url: url('pull', p.number), note: p.draft ? 'draft PR 작업 중 — 끝난 뒤 확인·머지 필요' : '검토·머지 대기 — 직접 확인 후 GitHub에서 머지 필요' }));
    }
    if (!prs.length && active.has(i.number)) waiting = [{ note: 'Workplace 에이전트 세션에서 진행 중' }]; // 병렬 작업: 이미 맡긴 이슈는 다시 추천하지 않는다
    const state = prs.length ? (prs.every((p) => p.draft) ? 'in-progress' : 'awaiting-merge') : active.has(i.number) ? 'working' : waiting.length ? 'blocked' : 'ready';
    const pr = priority(i.labels);
    const due = i.milestone?.due_on ? Date.parse(i.milestone.due_on) : null;
    return { number: i.number, title: i.title, url: url('issues', i.number), state, waiting, unclear, prio: pr?.v ?? 2, prioLabel: pr?.name ?? null, due, milestone: i.milestone ? { title: i.milestone.title, due: i.milestone.due_on ?? null } : null, blocking: [] };
  });
  for (const it of items) it.blocking = blocks.get(it.number) ?? [];

  const ranked = items.sort(cmp);
  const ready = ranked.filter((i) => i.state === 'ready');
  let status = 'ready';
  let pick = ready[0] ?? null;
  let question = null;
  if (!ranked.length) status = 'empty';
  else if (!ready.length) { status = 'blocked'; pick = ranked[0]; }
  else if (pick.unclear.length) {
    status = 'question';
    question = { number: pick.number, title: pick.title, refs: pick.unclear };
    pick = ready.find((i) => !i.unclear.length) ?? null;
  }

  let reasons = [];
  if (pick?.state === 'ready') {
    reasons.push(pick.prioLabel ? `우선순위 라벨 \`${pick.prioLabel}\`` : '우선순위 라벨이 없어 보통으로 간주');
    if (pick.milestone) reasons.push(`마일스톤 "${pick.milestone.title}"${pick.milestone.due ? `, 기한 ${pick.milestone.due.slice(0, 10)}` : ''}`);
    if (pick.blocking.length) reasons.push(`${list(pick.blocking)}이(가) 이 이슈를 기다리므로 먼저 끝내면 풀림`);
    const next = ready[ready.indexOf(pick) + 1];
    if (next) reasons.push(`차순위 #${next.number}보다 ${KEYS[diff(pick, next)]} 기준으로 앞섬`);
    for (const s of ranked.slice(0, ranked.indexOf(pick)).filter((i) => i.state !== 'ready'))
      reasons.push(`더 앞선 #${s.number}은(는) 지금 시작할 수 없어 건너뜀 (${s.state === 'working' ? '이미 에이전트 세션이 진행 중' : list(s.waiting.map((w) => w.number).filter(Boolean)) ? `${list(s.waiting.map((w) => w.number).filter(Boolean))} 대기` : s.waiting[0]?.note ?? '선행 조건'})`);
    reasons.push('선행 이슈와 연결된 PR이 없어 바로 시작 가능');
  } else if (pick) reasons = ['시작할 수 있는 이슈가 없어, 순위가 가장 높은 이슈와 기다리는 조건을 보여줌'];

  const order = [...ready, ...ranked.filter((i) => i.state !== 'ready')];
  const strip = ({ prio, due, unclear, ...rest }) => ({ ...rest, unclear });
  return {
    repo,
    status,
    canStart: status === 'ready',
    pick: pick && { ...strip(pick), reasons },
    question,
    queue: order.map(strip),
    prs: pulls.map((p) => ({ number: p.number, title: p.title, url: url('pull', p.number), draft: !!p.draft, closes: closes(p) })),
    counts: { issues: issues.length, prs: pulls.length },
  };
}
