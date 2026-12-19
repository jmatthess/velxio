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
const code = (args, stdio = 'inherit') => execFileSync('code', args, {
  stdio, encoding: 'utf8', shell: process.platform === 'win32',
});
// Builds before 0.7.0 had another publisher, so VS Code would keep both.
const OLD_ID = 'your-publisher.velxio-simulator';
if (code(['--list-extensions'], 'pipe').split(/\r?\n/).includes(OLD_ID)) {
  code(['--uninstall-extension', OLD_ID]);
}
code(['--install-extension', vsix, '--force']);
console.log(`[install-local] installed ${name} ${version}. Run "Developer: Reload Window" to load it.`);
