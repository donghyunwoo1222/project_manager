// 기록 파일 처리 회귀 테스트: 임시 폴더(WORKPLACE_DATA)에서만 읽고 쓴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const data = await mkdtemp(path.join(os.tmpdir(), 'wp-data-'));
process.env.WORKPLACE_DATA = data; // agent.js를 불러오기 전에 지정해야 한다
const { listSessions, getWork, setFolder, startRun, AgentError } = await import('../src/agent.js');

const issues = path.join(data, 'issues');
await mkdir(issues, { recursive: true });
const gitRepo = async (origin) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wp-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
  return dir;
};

test('깨진 기록 파일은 덮어쓰지 않고 따로 보존하고, 화면에 알린다', async () => {
  await writeFile(path.join(issues, 'o__n--5.json'), '{ broken');
  const { sessions, problems } = await listSessions();
  assert.deepEqual(sessions, []);
  assert.match(problems[0].message, /손상/);
  const files = await readdir(issues);
  const kept = files.find((f) => f.includes('.corrupt-'));
  assert.ok(kept, '손상 파일이 .corrupt-* 로 보존돼야 한다');
  assert.equal(await readFile(path.join(issues, kept), 'utf8'), '{ broken');
  assert.equal((await getWork('o/n', 5)).runs.length, 0); // 이후에도 서버는 정상 동작
});

test('읽기 오류(없는 파일이 아님)는 "처음"으로 취급하지 않고 문제로 알린다', async () => {
  await mkdir(path.join(issues, 'o__n--9.json')); // 파일 자리에 폴더 -> EISDIR
  const { problems } = await listSessions();
  assert.ok(problems.some((p) => p.file === 'o__n--9.json' && /읽지 못했습니다/.test(p.message)));
});

test('폴더 연결을 동시에 해도 서로 지우지 않는다', async () => {
  const a = await gitRepo('https://github.com/o/a.git');
  const b = await gitRepo('git@github.com:o/b.git');
  await Promise.all([setFolder('o/a', a), setFolder('o/b', b)]);
  const saved = JSON.parse(await readFile(path.join(data, 'projects.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['o/a', 'o/b']);
  assert.deepEqual((await readdir(data)).filter((f) => f.includes('.tmp-')), []); // 임시 파일이 남지 않는다
});

test('머지된 이슈에는 서버가 새 실행을 거부한다', async () => {
  await writeFile(path.join(issues, 'o__a--7.json'), JSON.stringify({ repo: 'o/a', issue: { number: 7, title: 't', url: 'u' }, branch: 'issue-7', plan: null, merged: '2026-01-01T00:00:00Z', runs: [] }));
  const issue = { number: 7, title: 't', body: '', url: 'https://github.com/o/a/issues/7' };
  await assert.rejects(startRun({ repo: 'o/a', issue, kind: 'plan', model: 'sonnet', effort: 'low', reason: '테스트' }), (e) => e instanceof AgentError && /머지/.test(e.message));
});
