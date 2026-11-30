// 기록 파일 저장 기본기: agent.js와 orchestrator.js가 함께 쓴다.
// 원칙: 읽지 못한 파일을 "없는 파일"로 취급하지 않고, 쓰다가 멈춰도 원본이 깨지지 않으며, 같은 파일에 대한 쓰기는 한 줄로 세운다.
import { mkdir, readFile, writeFile, rename, appendFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DATA = process.env.WORKPLACE_DATA ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');

// ---- 화면에 알릴 저장소 문제 {file, message, at} ----
const problems = [];
export const getProblems = () => [...problems];
export function note(file, message) {
  const p = { file: path.basename(file), message, at: new Date().toISOString() };
  console.error(`[workplace] ${p.file}: ${message}`);
  if (!problems.some((x) => x.file === p.file && x.message === p.message)) problems.push(p);
  if (problems.length > 20) problems.shift();
}

/** 파일이 없을 때만 fallback. 권한·잠금 오류는 그대로 던지고, 깨진 파일은 덮어쓰지 않게 따로 보존한다. */
export async function readJson(file, fallback) {
  let text;
  try { text = await readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  try { return JSON.parse(text.replace(/^﻿/, '')); } catch {
    const kept = `${file}.corrupt-${Date.now()}`;
    await rename(file, kept).catch(() => {});
    note(file, `파일이 손상되어 ${path.basename(kept)}로 보존했습니다.`);
    return fallback;
  }
}

// 임시 파일에 쓴 뒤 교체한다.
export async function atomicWrite(file, v) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(v, null, 1));
  for (let i = 0; ; i++) {
    try { return await rename(tmp, file); } catch (e) { if (i >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; await sleep(60); } // 백신 등이 잠깐 잡고 있을 때 재시도
  }
}
const queues = new Map();
/** 같은 키(파일 경로)에 대한 작업을 한 줄로 세운다: 동시 저장이 서로를 덮어쓰지 못하게. */
export const serial = (key, fn) => { const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn); queues.set(key, next); return next; };
export const writeJson = (file, v) => serial(file, () => atomicWrite(file, v));

// ---- 실행 로그: 기록 JSON이 커지지 않게 실행마다 별도 파일(한 줄에 이벤트 하나) ----
const logFile = (runId) => path.join(DATA, 'logs', `${runId}.log`);
export const appendLog = (runId, line) => serial(logFile(runId), async () => { await mkdir(path.dirname(logFile(runId)), { recursive: true }); await appendFile(logFile(runId), `${line}\n`); });
/** 예전 기록에 들어 있던 로그를 파일로 옮긴다. */
export const writeLog = (runId, lines) => serial(logFile(runId), async () => { await mkdir(path.dirname(logFile(runId)), { recursive: true }); await writeFile(logFile(runId), `${lines.join('\n')}\n`); });
/** 로그 줄 배열, 파일이 없으면 null. */
export async function readLog(runId) {
  if (!/^[\w-]+$/.test(runId)) return null;
  try { return (await readFile(logFile(runId), 'utf8')).split('\n').filter(Boolean); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
