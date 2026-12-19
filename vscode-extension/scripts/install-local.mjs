// Install the .vsix that `npm run package` just built into the local VS Code,
// replacing the installed copy. Run through `npm run install:local`, which
// rebuilds the webview from ../frontend/src first, so the installed extension
// is never older than the simulator sources.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { name, version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const vsix = path.join(root, `${name}-${version}.vsix`);
if (!existsSync(vsix)) {
  console.error(`[install-local] ${vsix} is missing: run "npm run package" first.`);
  process.exit(1);
}
// `code` is a .cmd shim on Windows, which execFile only runs through a shell.
execFileSync('code', ['--install-extension', vsix, '--force'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
console.log(`[install-local] installed ${name} ${version}. Run "Developer: Reload Window" to load it.`);
