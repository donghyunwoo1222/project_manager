// 이슈 본문·에이전트 보고에서 "사람이 직접 확인할 항목"을 뽑는다. 순수 함수.
const HEAD = /(manual verification|manual check|직접 확인|수동 확인)/i;
const ITEM = /^\s*(?:[-*]\s+\[[ xX]\]|[-*]|\d+[.)])\s+(.+?)\s*$/;
const isHeading = (l) => /^#{1,6}\s/.test(l) || /^\*\*[^*]+\*\*:?\s*$/.test(l.trim());

/** "직접 확인" 제목 아래의 목록 항목(체크박스·글머리·번호)만. 다음 제목이 나오면 끝. */
export function manualItems(text) {
  const out = [];
  let inside = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (isHeading(line)) { inside = HEAD.test(line); continue; }
    const m = inside && ITEM.exec(line);
    if (m) out.push(m[1].replace(/\*\*|`/g, '').slice(0, 200));
  }
  return out.slice(0, 10);
}

/** 이슈 본문 + 마지막 구현 보고에서 합친, 중복 없는 확인 항목 {text, done}. */
export function checklist(issueBody, resultText, checks = {}) {
  return [...new Set([...manualItems(issueBody), ...manualItems(resultText)])].map((text) => ({ text, done: !!checks[text] }));
}
