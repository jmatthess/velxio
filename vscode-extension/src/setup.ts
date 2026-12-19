/**
 * "Velxio: Set Up": install what the backend needs, natively on Windows
 * (Arduino and Pico) or inside an existing WSL distro (ESP32 and Rust too).
 * WSL itself is a prerequisite and is never installed from here.
 */

import * as vscode from 'vscode';
import { spawnSync } from 'child_process';
import * as path from 'path';
import { BackendManager, toWslPath } from './BackendManager';

const WSL_DOCS = 'https://learn.microsoft.com/windows/wsl/install';
const README = 'https://github.com/jmatthess/velxio/blob/master/vscode-extension/README.md';

export async function setUp(extensionPath: string, backend: BackendManager): Promise<void> {
  if (process.platform !== 'win32') {
    const choice = await vscode.window.showInformationMessage(
      'Velxio: Set Up is for Windows. The README lists the steps for other systems.', 'Open README');
    if (choice) void vscode.env.openExternal(vscode.Uri.parse(README));
    return;
  }
  const pick = await vscode.window.showQuickPick([
    { label: 'Arduino and Pico, on Windows', detail: 'Needs Python 3.10 or newer.', run: setUpWindows },
    { label: 'ESP32 and Rust too, in WSL', detail: 'Needs WSL with Ubuntu. About 6 GB and 10-20 minutes.', run: setUpWsl },
  ], { title: 'Velxio: Set Up', placeHolder: 'What do you want to simulate?' });
  await pick?.run(extensionPath, backend);
}

async function setUpWindows(extensionPath: string, backend: BackendManager): Promise<void> {
  const backendDir = requireBackendDir(backend);
  if (!backendDir) return;
  await useHost(backend, 'native');
  vscode.window.createTerminal({
    name: 'Velxio setup',
    shellPath: 'powershell.exe',
    shellArgs: ['-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(extensionPath, 'scripts', 'setup-windows.ps1'), '-BackendDir', backendDir],
    iconPath: new vscode.ThemeIcon('tools'),
  }).show();
}

export async function setUpWsl(extensionPath: string, backend: BackendManager): Promise<void> {
  const backendDir = requireBackendDir(backend);
  if (!backendDir) return;
  const distro = await pickDistro();
  if (!distro) return;
  await useHost(backend, 'wsl');
  vscode.window.createTerminal({
    name: `Velxio WSL setup (${distro})`,
    shellPath: 'wsl.exe',
    shellArgs: ['-d', distro, '--', 'bash',
      toWslPath(path.join(extensionPath, 'scripts', 'setup-wsl.sh')), toWslPath(backendDir)],
    iconPath: new vscode.ThemeIcon('tools'),
  }).show();
}

function requireBackendDir(backend: BackendManager): string | null {
  const dir = backend.resolveBackendDir();
  if (!dir) void vscode.window.showErrorMessage('The Velxio backend is missing from the extension. Reinstall it.');
  return dir;
}

async function useHost(backend: BackendManager, host: 'native' | 'wsl'): Promise<void> {
  await backend.stop(); // it may be running on the other host
  await vscode.workspace.getConfiguration('velxio').update('backendHost', host, vscode.ConfigurationTarget.Global);
}

/** The configured distro if it exists, else one the user picks. */
async function pickDistro(): Promise<string | undefined> {
  // wsl.exe prints UTF-16; it fails when WSL or every distro is missing.
  const res = spawnSync('wsl.exe', ['-l', '-q'], { encoding: 'utf16le', windowsHide: true, timeout: 15000 });
  const distros = res.status === 0
    ? res.stdout.split(/\r?\n/).map((d) => d.trim()).filter((d) => d && !d.startsWith('docker-desktop'))
    : [];
  if (distros.length === 0) {
    const choice = await vscode.window.showErrorMessage(
      'ESP32 and Rust need WSL with Ubuntu. Install it, then run "Velxio: Set Up" again.', 'How to Install WSL');
    if (choice) void vscode.env.openExternal(vscode.Uri.parse(WSL_DOCS));
    return undefined;
  }
  const configured = BackendManager.configuredDistro();
  if (distros.includes(configured)) return configured;
  const pick = await vscode.window.showQuickPick(distros, {
    title: 'Velxio: WSL distro', placeHolder: `${configured} is not installed. Pick an Ubuntu distro to use instead.`,
  });
  if (pick) {
    await vscode.workspace.getConfiguration('velxio').update('wslDistro', pick, vscode.ConfigurationTarget.Global);
  }
  return pick;
}
