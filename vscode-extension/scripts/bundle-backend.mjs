// Copy the backend's git-tracked runtime files into ./backend, so the .vsix
// works without a Velxio checkout. Text files are written with LF: they also
// run inside WSL.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.resolve(root, '..', 'backend');
const target = path.join(root, 'backend');

const files = execFileSync('git', ['ls-files', '-z', '--',
  'app', 'sdk', 'board-indexes', 'requirements.txt', 'scripts/ldgen_cache.py',
], { cwd: source, encoding: 'utf8' }).split('\0').filter(Boolean);
if (!files.includes('app/main.py')) throw new Error(`No Velxio backend in ${source}`);

rmSync(target, { recursive: true, force: true });
for (const file of files) {
  const data = readFileSync(path.join(source, file));
  const isText = !data.includes(0);
  mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
  writeFileSync(path.join(target, file),
    isText ? Buffer.from(data.toString('latin1').replace(/\r\n/g, '\n'), 'latin1') : data);
}
console.log(`[bundle-backend] ${files.length} files -> ${target}`);
