// 후속 승인에는 검증 당시의 이슈 설명과 실제 작업 파일 바이트가 일치해야 한다.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec('git', args, { cwd, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 })).stdout;

export async function reviewSnapshot(issue, cwd) {
  try {
    const root = await realpath(cwd);
    const isInside = (target) => {
      const rel = path.relative(root, target);
      return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
    };
    const hash = createHash('sha256');
    const add = (value) => hash.update(String(Buffer.byteLength(value))).update(':').update(value);
    const [index, fileList, head] = await Promise.all([
      git(root, 'ls-files', '--stage', '-z'),
      git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'),
      git(root, 'rev-parse', '--verify', 'HEAD').catch(() => ''),
    ]);
    add(JSON.stringify([issue.title ?? '', issue.body ?? '']));
    add(head);
    add(index);

    const names = fileList.toString('utf8');
    if (!Buffer.from(names).equals(fileList)) return null;
    for (const name of [...new Set(names.split('\0').filter(Boolean))].sort()) {
      const file = path.resolve(root, name);
      if (!isInside(file)) return null;
      add(name);
      const info = await lstat(file).catch((err) => { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null; throw err; });
      if (!info) { add('missing'); continue; }
      if (!isInside(await realpath(path.dirname(file)))) return null;
      if (info.isSymbolicLink()) { add('link'); add(await readlink(file, { encoding: 'buffer' })); continue; }
      // 디렉터리(하위 Git 저장소)나 특수 파일은 현재 앱에서 검증 대상의 내용으로 고정할 수 없다.
      if (!info.isFile()) return null;
      const bytes = createHash('sha256');
      for await (const chunk of createReadStream(file)) bytes.update(chunk);
      add(String(info.mode));
      add(bytes.digest());
    }
    return hash.digest('hex');
  } catch { return null; }
}
