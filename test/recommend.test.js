import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { recommend, textRefs } from '../src/recommend.js';

const samples = JSON.parse(await readFile(new URL('../fixtures/sample.json', import.meta.url)));
const run = (name, assume) => recommend(structuredClone(samples[name]), assume);
const state = (r, n) => r.queue.find((i) => i.number === n).state;

test('선행 이슈 표기를 읽는다', () => {
  assert.deepEqual(textRefs('Blocked by #3 and #4'), [3, 4]);
  assert.deepEqual(textRefs('## 선행 이슈\n- #10\n- #11\n\n## 완료 기준\n#99'), [10, 11]);
  assert.deepEqual(textRefs('선행 관계를 확인한다'), []);
});

test('mixed: 시작 가능한 #10을 고르고 앞선 차단 이슈를 설명한다', () => {
  const r = run('mixed');
  assert.equal(r.status, 'ready');
  assert.equal(r.pick.number, 10);
  assert.equal(r.canStart, true);
  assert.match(r.pick.reasons.join('\n'), /#11, #12/);
  assert.match(r.pick.reasons.join('\n'), /더 앞선 #11/);
  assert.equal(state(r, 11), 'blocked');
  assert.equal(state(r, 13), 'awaiting-merge');
  assert.deepEqual(r.queue.find((i) => i.number === 14).waiting.map((w) => [w.number, w.note]), [[13, 'PR #20 검토·머지 대기']]);
  assert.deepEqual(r.counts, { issues: 6, prs: 1 });
});

test('blocked: 시작 가능 이슈가 없으면 기다리는 대상을 보여준다', () => {
  const r = run('blocked');
  assert.equal(r.status, 'blocked');
  assert.equal(r.canStart, false);
  assert.equal(r.pick.number, 31);
  assert.deepEqual(r.pick.waiting.map((w) => w.number), [40]);
  assert.match(r.queue.find((i) => i.number === 30).waiting[0].note, /PR #40 \(draft\)/);
  assert.match(r.queue.find((i) => i.number === 32).waiting[0].note, /blocked/);
});

test('question: 관계가 불명확하고 추천이 달라질 때만 묻는다', () => {
  const q = run('question');
  assert.equal(q.status, 'question');
  assert.deepEqual(q.question, { number: 50, title: '리포트 내보내기', refs: [99] });
  assert.equal(q.pick.number, 51);
  assert.equal(run('question', { 99: 'free' }).pick.number, 50);
  const waited = run('question', { 99: 'wait' });
  assert.equal(waited.status, 'ready');
  assert.equal(waited.pick.number, 51);
});

test('병렬 작업: 이미 세션이 맡은 이슈는 다시 추천하지 않고 다음 이슈를 고른다', () => {
  const r = run('mixed');
  assert.equal(r.pick.number, 10);
  const next = recommend({ ...structuredClone(samples.mixed), active: [10] });
  assert.equal(next.pick.number, 15);
  assert.equal(state(next, 10), 'working');
  assert.match(next.queue.find((i) => i.number === 10).waiting[0].note, /세션/);
});

test('열린 이슈가 없으면 empty', () => {
  const r = recommend({ repo: 'a/b', issues: [], pulls: [] });
  assert.equal(r.status, 'empty');
  assert.equal(r.pick, null);
});
