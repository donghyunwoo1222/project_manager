// 기록 파일 처리 회귀 테스트: 임시 폴더(WORKPLACE_DATA)에서만 읽고 쓴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, copyFile, rm } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';

const data = await mkdtemp(path.join(os.tmpdir(), 'wp-data-'));
process.env.WORKPLACE_DATA = data; // agent.js를 불러오기 전에 지정해야 한다
const { listSessions, getWork, getRun, setFolder, startRun, AgentError } = await import('../src/agent.js');
const { decideIntent } = await import('../src/orchestrator.js');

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

const run8 = { repo: 'o/a', issue: { number: 8, title: 't', body: '', url: 'https://github.com/o/a/issues/8' }, kind: 'plan', model: 'sonnet', effort: 'low', reason: '테스트' };

test('한도: 동시 실행 상한과 일일 비용 상한이 에이전트를 띄우기 전에 막는다', async () => {
  process.env.WORKPLACE_MAX_PARALLEL = '0';
  await assert.rejects(startRun(run8), (e) => e instanceof AgentError && e.status === 409 && /동시 실행 상한/.test(e.message));
  delete process.env.WORKPLACE_MAX_PARALLEL;
  process.env.WORKPLACE_DAILY_USD = '0';
  await assert.rejects(startRun(run8), (e) => e instanceof AgentError && e.status === 409 && /일일 상한/.test(e.message));
  delete process.env.WORKPLACE_DAILY_USD;
});

test('예전 기록에 들어 있던 로그는 별도 파일로 옮겨지고, 로그 조회 결과는 그대로다', async () => {
  const run = { id: 'abc-123', kind: 'plan', status: 'done', startedAt: '2026-01-01T00:00:00Z', events: [], log: ['{"a":1}', '{"b":2}'] };
  const file = path.join(issues, 'o__a--11.json');
  await writeFile(file, JSON.stringify({ repo: 'o/a', issue: { number: 11, title: 't', url: 'u' }, branch: null, plan: null, runs: [run] }));
  const got = await getRun('o/a', 11, 'abc-123', true);
  assert.deepEqual(got.log, ['{"a":1}', '{"b":2}']);
  assert.equal(await readFile(path.join(data, 'logs', 'abc-123.log'), 'utf8'), '{"a":1}\n{"b":2}\n');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).runs[0].log, undefined); // 기록 JSON에서는 빠졌다
});

test('서버 재시작 후 "실행 중"으로 남은 기록: claude가 아닌 프로세스는 건드리지 않고 중단으로 표시한다', async () => {
  // pid가 이 테스트 프로세스(node)를 가리켜도 이름이 claude가 아니므로 종료하면 안 된다
  const run = { id: 'orph-1', kind: 'plan', status: 'running', pid: process.pid, startedAt: new Date().toISOString(), events: [] };
  await writeFile(path.join(issues, 'o__a--12.json'), JSON.stringify({ repo: 'o/a', issue: { number: 12, title: 't', url: 'u' }, branch: null, plan: null, runs: [run] }));
  const w = await getWork('o/a', 12);
  assert.equal(w.runs[0].status, 'failed');
  assert.equal(w.runs[0].error, '서버가 재시작되어 중단됨'); // "프로세스를 종료했습니다"가 붙지 않아야 한다
  assert.equal(process.kill(process.pid, 0), true); // 우리 프로세스는 멀쩡하다
});

test('남은 claude 프로세스: 이름과 시작 시각이 모두 맞을 때만 종료한다 (Windows)', { skip: process.platform !== 'win32' && 'Windows 전용' }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wp-fake-'));
  const exe = path.join(dir, 'claude.exe'); // node를 claude라는 이름으로 복사: 서버의 자식이 아니라 따로 떠 있는 "남은" 프로세스 흉내
  await copyFile(process.execPath, exe);
  const spawnFake = () => spawn(exe, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const record = (n, id, pid, startedAt) => writeFile(path.join(issues, `o__a--${n}.json`), JSON.stringify({ repo: 'o/a', issue: { number: n, title: 't', url: 'u' }, branch: null, plan: null, runs: [{ id, kind: 'plan', status: 'running', pid, startedAt, events: [] }] }));

  // 1) 기록의 시작 시각과 프로세스 시작 시각이 맞는 claude -> 종료한다
  const startedAt = new Date().toISOString();
  const target = spawnFake();
  const targetExit = new Promise((ok) => target.once('exit', ok));
  // 2) 이름은 claude지만 시작 시각이 전혀 다른 프로세스(pid 재사용 흉내) -> 건드리지 않는다
  const bystander = spawnFake();
  await sleep(1000);
  await record(13, 'orph-2', target.pid, startedAt);
  await record(14, 'orph-3', bystander.pid, '2020-01-01T00:00:00Z');

  const w1 = await getWork('o/a', 13);
  assert.match(w1.runs[0].error, /종료했습니다/);
  assert.equal(await Promise.race([targetExit.then(() => 'exited'), sleep(8000).then(() => 'still running')]), 'exited');

  const w2 = await getWork('o/a', 14);
  assert.equal(w2.runs[0].error, '서버가 재시작되어 중단됨'); // 종료했다는 말이 붙지 않는다
  assert.equal(bystander.exitCode, null); // 아직 살아 있다
  bystander.kill();
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

test('제안 승인: 이미 처리된 제안은 409, 그 사이 상태가 바뀐 항목은 건너뛰고 이유를 남긴다', async () => {
  await writeFile(path.join(issues, 'o__a--20.json'), JSON.stringify({ repo: 'o/a', issue: { number: 20, title: 't', url: 'u' }, branch: null, plan: null,
    runs: [{ id: 'r-20', kind: 'plan', status: 'done', startedAt: '2026-01-01T00:00:00Z', events: [] }] })); // 이미 실행 기록이 있는 이슈
  const mk = (id) => ({ id, createdAt: '2026-01-01T00:00:00Z', status: 'proposed', repo: 'o/a', reason: 'r', items: [{ issue: 20, title: 't', model: 'sonnet', effort: 'low', reason: 'x' }], rejected: [] });
  await writeFile(path.join(data, 'orchestrator.json'), JSON.stringify({ messages: [], intents: [mk('i-1'), mk('i-2')] }));

  const applied = await decideIntent('i-1', 'approve');
  assert.equal(applied.status, 'applied');
  assert.match(applied.results[0].error, /실행 기록이 생겨 건너뜀/); // 승인 시점에 다시 확인했다
  await assert.rejects(decideIntent('i-1', 'approve'), (e) => e instanceof AgentError && e.status === 409); // 두 번째 승인은 실행되지 않는다

  assert.equal((await decideIntent('i-2', 'reject')).status, 'rejected');
  await assert.rejects(decideIntent('i-2', 'approve'), (e) => e.status === 409); // 거부한 제안은 승인할 수 없다
  await assert.rejects(decideIntent('nope', 'approve'), (e) => e.status === 404);
});
