import test from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWED, DENIED } from '../src/agent.js';

test('에이전트 git 권한: 커밋·origin 푸시·PR 생성은 허용하고 머지·강제 푸시·기본 브랜치 푸시는 막는다', () => {
  for (const rule of ['Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git push origin:*)', 'Bash(git push -u origin:*)', 'Bash(gh pr create:*)', 'Bash(npm ci:*)'])
    assert.ok(ALLOWED.includes(rule), `${rule} 허용`);
  assert.ok(!ALLOWED.some((rule) => /gh pr merge|gh api|gh:\*|git push:\*/.test(rule)), '머지·gh 전체·임의 원격 푸시는 허용하지 않는다');
  for (const rule of ['Bash(git push*--force*)', 'Bash(git push*--delete*)', 'Bash(git push* main*)', 'Bash(gh pr create*--repo*)', 'Edit(.git/**)'])
    assert.ok(DENIED.includes(rule), `${rule} 거부`);
  assert.deepEqual(ALLOWED.filter((rule) => DENIED.includes(rule)), [], '같은 규칙이 허용과 거부에 함께 있으면 안 된다');
});
