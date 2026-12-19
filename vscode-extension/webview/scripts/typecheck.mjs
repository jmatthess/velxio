// Type-check the webview sources.
//
// The webview imports the real app from ../../frontend/src, so tsc follows
// those imports and also reports the frontend's known pre-existing errors
// (wokwi JSX element types etc., see CLAUDE.md "Pre-existing TypeScript
// Errors"), which are not ours to fix here. This script fails only on errors
// located in this package (webview/src, vite.config.ts) and prints a count of
// the frontend ones for information.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

const res = spawnSync(process.execPath, [tsc, '--noEmit', '-p', root, '--pretty', 'false'], {
  cwd: root,
  encoding: 'utf-8',
});
const lines = `${res.stdout}${res.stderr}`.split(/\r?\n/).filter((l) => /error TS\d+/.test(l));
const ours = lines.filter((l) => /^(src[\\/]|vite\.config\.ts)/.test(l));
const theirs = lines.length - ours.length;

if (theirs > 0) console.log(`[typecheck] ${theirs} error(s) inside frontend/src ignored (pre-existing, not part of the webview).`);
if (ours.length > 0) {
  console.error(ours.join('\n'));
  console.error(`[typecheck] ${ours.length} error(s) in the webview sources.`);
  process.exit(1);
}
console.log('[typecheck] webview sources OK');
