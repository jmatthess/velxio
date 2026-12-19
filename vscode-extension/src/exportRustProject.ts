import * as vscode from 'vscode';
import * as path from 'path';
import { ProjectConfig } from './ProjectConfig';
import { RUST_BOARDS } from './types';

export async function exportRustProject(): Promise<void> {
  const activeFile = vscode.window.activeTextEditor?.document.uri;
  const folders = vscode.workspace.workspaceFolders;
  const folder = (activeFile && vscode.workspace.getWorkspaceFolder(activeFile))
    ?? (folders?.length === 1 ? folders[0] : undefined);
  if (!folder) {
    void vscode.window.showErrorMessage('Open a Cargo workspace and select a file in it.');
    return;
  }

  try {
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(folder.uri, folder.name + '.vlx'),
      filters: { 'Velxio project': ['vlx'] },
    });
    if (!uri) return;

    const files = await readRustFiles(folder.uri);

    // velxio.toml's board when it is a Rust board (C6, C3 or S3), else the C6.
    const configured = new ProjectConfig(folder.uri.fsPath).getBoard();
    const board = RUST_BOARDS.has(configured) ? configured : 'xiao-esp32c6';
    const group = `group-${board}`;
    const project = {
      format: 'velxio-project',
      version: 1,
      exportedAt: new Date().toISOString(),
      name: folder.name,
      boards: [{
        id: board,
        boardKind: board,
        x: 0,
        y: 0,
        activeFileGroupId: group,
        languageMode: 'rust',
      }],
      fileGroups: { [group]: files },
      components: [],
      wires: [],
      activeBoardId: board,
    };
    await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(project)));
    const action = await vscode.window.showInformationMessage(
      'Rust project exported. Import the .vlx file in the deployed simulator.',
      'Open Deployed Simulator',
    );
    if (action) await vscode.commands.executeCommand('velxio.openDeployedSimulator');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage('Velxio could not export the Rust project. ' + message);
  }
}

/** The Cargo project at `root` as backend compile files (names relative to root). */
export async function readRustFiles(root: vscode.Uri) {
  const include = '{Cargo.toml,Cargo.lock,build.rs,rust-toolchain,rust-toolchain.toml,.clippy.toml,clippy.toml,.rustfmt.toml,rustfmt.toml,.cargo/*.toml,src/**,crates/**,examples/**,tests/**,benches/**,assets/**,**/*.x,**/*.ld}';
  const candidates = await vscode.workspace.findFiles(
    new vscode.RelativePattern(root, include),
    '**/{target,.git,node_modules}/**',
    2001,
  );
  const files: Array<{ name: string; content: string }> = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let totalSize = 0;
  if (candidates.length > 2000) throw new Error('The project exceeds the Rust compiler limit of 2,000 files.');
  for (const candidate of candidates) {
    const name = path.relative(root.fsPath, candidate.fsPath).split(path.sep).join('/');
    const stat = await vscode.workspace.fs.stat(candidate);
    if (stat.type !== vscode.FileType.File) throw new Error('Expected a regular file at ' + name);
    const limit = 1024 * 1024;
    if (stat.size > limit) throw new Error(name + ' exceeds the 1 MiB file limit.');
    const bytes = await vscode.workspace.fs.readFile(candidate);
    totalSize += bytes.byteLength;
    if (bytes.byteLength > limit || totalSize > 16 * limit) throw new Error('The project exceeds the Rust compiler size limits.');
    try {
      files.push({ name, content: decoder.decode(bytes) });
    } catch {
      throw new Error(name + ' must be UTF-8 text.');
    }
  }
  if (!files.some(file => file.name === 'Cargo.toml')) {
    throw new Error('Open the folder containing the project’s Cargo.toml.');
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  return files;
}
