import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { setFolder, startRun, AgentError } from '../src/agent.js';

const git = (cwd, ...a) => execFileSync('git', a, { cwd });
const issue = { number: 1, title: 'x', body: '', url: 'https://github.com/o/n/issues/1' };
const base = { repo: 'o/none-linked', issue, kind: 'plan', model: 'sonnet', effort: 'high', reason: '테스트' };

test('setFolder: 폴더가 없거나 git이 아니거나 origin이 다르면 거부한다', async () => {
  await assert.rejects(setFolder('o/n', path.join(os.tmpdir(), 'workplace-none-xyz')), AgentError);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wp-'));
  await assert.rejects(setFolder('o/n', dir), /git 저장소/);
  git(dir, 'init', '-q');
  git(dir, 'remote', 'add', 'origin', 'https://github.com/other/repo.git');
  await assert.rejects(setFolder('o/n', dir), /origin/);
});

test('startRun: 잘못된 입력은 에이전트를 띄우기 전에 거부한다', async () => {
  await assert.rejects(startRun({ ...base, model: 'gpt' }), /모델/);
  await assert.rejects(startRun({ ...base, effort: 'ultra' }), /추론 수준/);
  await assert.rejects(startRun({ ...base, reason: '  ' }), /이유/);
  await assert.rejects(startRun({ ...base, kind: 'followup', text: '' }), /내용/);
  await assert.rejects(startRun(base), /로컬 폴더/); // 연결된 폴더 없음
});
