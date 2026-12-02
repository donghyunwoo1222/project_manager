// GitHub 읽기 전용 조회 (GET만 사용). 토큰은 서버에서만 쓰고 브라우저로 보내지 않는다.
import { execFileSync } from 'node:child_process';
import { textRefs } from './recommend.js';

export class GitHubError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

let token;
function getToken() {
  if (token === undefined) {
    try { token = process.env.GITHUB_TOKEN || execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { token = ''; } // 토큰 없이도 public 저장소는 조회 가능
  }
  return token;
}

async function get(path) {
  let res;
  try {
    res = await fetch(`https://api.github.com${path}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'workplace', ...(getToken() && { authorization: `Bearer ${getToken()}` }) },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) { throw new GitHubError('network', `GitHub에 연결하지 못했습니다: ${e.message}`); }
  if (res.ok) return res.json();
  if (res.status === 404) throw new GitHubError('not-found', '저장소 또는 항목을 찾을 수 없습니다. 이름을 확인하거나 private 저장소라면 GITHUB_TOKEN/gh 로그인을 확인하세요.');
  if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') throw new GitHubError('rate-limit', 'GitHub API 호출 한도를 초과했습니다. 잠시 뒤 다시 시도하거나 GITHUB_TOKEN을 설정하세요.');
  if (res.status === 401 || res.status === 403) throw new GitHubError('auth', `GitHub 인증/권한 오류(${res.status})입니다. 토큰을 확인하세요.`);
  throw new GitHubError('http', `GitHub 응답 오류(${res.status})`);
}

async function pages(path) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

export async function fetchRaw(repo) {
  const base = `/repos/${repo}`;
  const [all, pulls] = await Promise.all([pages(`${base}/issues?state=open`), pages(`${base}/pulls?state=open`)]);
  const issues = all.filter((i) => !i.pull_request); // issues 엔드포인트는 PR도 섞여 나온다

  // GitHub 네이티브 "blocked by" 관계
  await Promise.all(issues.filter((i) => i.issue_dependencies_summary?.blocked_by > 0).map(async (i) => {
    i._blockedBy = (await get(`${base}/issues/${i.number}/dependencies/blocked_by`)).filter((b) => b.state === 'open').map((b) => b.number);
  }));

  // 본문이 가리키는 #N 중 열린 목록에 없는 것: 닫혔는지 / 존재하지 않는지 확인
  const open = new Set([...issues, ...pulls].map((x) => x.number));
  const refs = [...new Set(issues.flatMap((i) => textRefs(i.body)))].filter((n) => !open.has(n)).slice(0, 30);
  const known = {};
  await Promise.all(refs.map(async (n) => {
    try { await get(`${base}/issues/${n}`); known[n] = 'closed'; }
    catch (e) { if (e.kind === 'not-found') known[n] = 'missing'; else throw e; }
  }));
  return { repo, issues, pulls, known };
}

/** GitHub 링크(https://github.com/o/n/..., github.com/o/n.git) 또는 owner/name -> "owner/name". 형식이 틀리면 null. */
export function parseRepo(input) {
  const m = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([\w-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(String(input ?? '').trim());
  return m && !/^\.{1,2}$/.test(m[2]) ? `${m[1]}/${m[2]}` : null;
}

// README 앞부분만: 배지·이미지·HTML 줄은 빼고 제목 기호를 걷어낸다
const excerpt = (md) => md.split('\n').map((l) => l.trim()).filter((l) => l && !/^(!\[|\[!\[|<|---|```)/.test(l)).map((l) => l.replace(/^#+\s*/, '')).join('\n').slice(0, 600);

/** 작업 브랜치로 올라온 PR의 실제 상태. 머지 여부는 GitHub의 merged_at으로만 판단한다. */
export async function fetchBranchPr(repo, branch) {
  const prs = await get(`/repos/${repo}/pulls?head=${repo.split('/')[0]}:${encodeURIComponent(branch)}&state=all&per_page=5`);
  const p = prs[0];
  return p ? { number: p.number, url: `https://github.com/${repo}/pull/${p.number}`, state: p.merged_at ? 'merged' : p.state, draft: p.draft, mergedAt: p.merged_at } : null;
}

/** 에이전트에 넘길 이슈 원문. 사람이 다시 입력할 필요가 없다. */
export async function fetchIssue(repo, number) {
  const i = await get(`/repos/${repo}/issues/${number}`);
  if (i.pull_request) throw new GitHubError('not-issue', `#${number}은(는) 이슈가 아니라 PR입니다.`);
  return { number: i.number, title: i.title, state: i.state, body: i.body ?? '', url: `https://github.com/${repo}/issues/${i.number}` };
}

/** 프로젝트가 무엇인지 보여줄 개요: 설명, README 요약, 열린 마일스톤, 마지막 푸시. */
export async function fetchProject(repo) {
  const base = `/repos/${repo}`;
  const [info, milestones, readme] = await Promise.all([
    get(base),
    get(`${base}/milestones?state=open`),
    get(`${base}/readme`).catch((e) => { if (e.kind === 'not-found') return null; throw e; }), // README 없는 저장소는 정상
  ]);
  return {
    repo,
    url: `https://github.com/${repo}`,
    description: info.description,
    topics: info.topics ?? [],
    pushedAt: info.pushed_at,
    readme: readme && excerpt(Buffer.from(readme.content, 'base64').toString('utf8')),
    milestones: milestones.map((m) => ({ title: m.title, due: m.due_on, open: m.open_issues, closed: m.closed_issues })),
  };
}
