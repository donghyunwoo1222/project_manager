// 에이전트 실행 주변의 안전 장치: 순수 함수(파일·네트워크 접근 없음)

// ---- 비밀값: 에이전트에 넘기지 않고, 기록에도 남기지 않는다 ----
const SECRET_ENV = /^(GITHUB_TOKEN|GH_TOKEN|GITHUB_PAT|GITHUB_ENTERPRISE_TOKEN|GH_ENTERPRISE_TOKEN)$/i;
/** 에이전트가 실행하는 명령(npm test 등)이 물려받는 환경변수에서 GitHub 토큰을 뺀다. */
export const cleanEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !SECRET_ENV.test(k)));

const TOKEN_RE = /(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g;
/** 실행 로그·대화에 토큰이 찍혀도 data/ 기록에는 남기지 않는다. */
export const mask = (s) => String(s).replace(TOKEN_RE, '[가려짐]');

// ---- git origin ----
/** origin URL이 GitHub 저장소를 가리킬 때만 owner/name. 앞부분을 고정해 'https://evil.example/github.com/o/r' 같은 것을 거른다. */
export const originRepo = (origin) => {
  const m = /^(?:https?:\/\/(?:[^@/\s]+@)?|ssh:\/\/git@|git@)(?:www\.)?github\.com[:/]([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(origin).trim());
  return m ? `${m[1]}/${m[2]}` : null;
};
/** 화면·오류에 origin을 보일 때 URL 안의 사용자:토큰@ 를 지운다. */
export const redact = (url) => String(url).replace(/\/\/[^@/\s]+@/, '//');

// ---- 프롬프트: 외부 글은 "데이터"로 구분한다 ----
/** 신뢰할 수 없는 글(이슈 본문 등)을 태그로 감싼다. 본문 안의 같은 계열 태그는 지워 태그 밖으로 빠져나오지 못하게 한다. */
export const fence = (name, text) => `<${name}>\n${String(text ?? '').replace(/<\/?untrusted_[a-z_]+>/gi, '[태그 제거]')}\n</${name}>`;

// ---- 에이전트가 고친 "실행 설정" 파일 ----
// 에이전트가 npm test·pytest를 실행할 수 있으므로, 그 명령이 읽는 파일이 바뀌면 사람이 diff를 먼저 보게 알린다.
const SENSITIVE = [
  /(^|\/)package\.json$/, /(^|\/)\.npmrc$/, /(^|\/)(conftest\.py|pytest\.ini|setup\.cfg|pyproject\.toml|tox\.ini|Makefile)$/,
  /(^|\/)\.(github|claude|husky|vscode)\//, /(^|\/)(jest|vitest|vite|webpack|babel|eslint)\.config\.[cm]?[jt]s$/, /(^|\/)scripts\//,
];
/** `git status --porcelain` 출력에서 실행 설정 파일 경로만. */
export const sensitiveChanges = (porcelain) => {
  const files = String(porcelain ?? '').split('\n').filter(Boolean).map((l) => l.slice(3).split(' -> ').at(-1).replace(/^"|"$/g, ''));
  return [...new Set(files.filter((f) => SENSITIVE.some((re) => re.test(f))))];
};
