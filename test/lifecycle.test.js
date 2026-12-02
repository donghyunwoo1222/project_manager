import test from 'node:test';
import assert from 'node:assert/strict';
import { manualItems, checklist } from '../src/lifecycle.js';

test('이슈 본문: Manual verification 아래 체크박스만 뽑는다', () => {
  const body = '## Acceptance Criteria\n\n### 🤖 Automated tests\n\n- [ ] tsc 통과\n\n### 👁️ Manual verification\n\n- [ ] 도장이 문서에 보인다\n- [x] 승인자 이름이 나온다\n\n## Files\n- `a.ts`\n';
  assert.deepEqual(manualItems(body), ['도장이 문서에 보인다', '승인자 이름이 나온다']);
});

test('에이전트 보고: 직접 확인 제목 아래 번호·글머리, 굵은 제목도 인식', () => {
  const r = '## 바뀐 점\n- 코드 수정\n\n## 사람이 직접 확인할 항목\n1. `npm start` 실행\n2. **화면**에서 카드 확인\n\n## 남은 작업\n- 없음';
  assert.deepEqual(manualItems(r), ['npm start 실행', '화면에서 카드 확인']);
  assert.deepEqual(manualItems('**직접 확인할 항목**\n- 하나\n**남은 작업**\n- 둘'), ['하나']);
});

test('checklist: 합치고 중복 제거, 완료 표시 유지', () => {
  const l = checklist('### 직접 확인\n- [ ] A\n- [ ] B', '## 직접 확인할 항목\n- B\n- C', { B: true });
  assert.deepEqual(l, [{ text: 'A', done: false }, { text: 'B', done: true }, { text: 'C', done: false }]);
  assert.deepEqual(checklist('', undefined), []);
});
