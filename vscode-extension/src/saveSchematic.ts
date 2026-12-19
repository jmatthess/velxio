import * as vscode from 'vscode';

export async function saveSchematic(svg: string): Promise<void> {
  try {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const defaultUri = folder && vscode.Uri.joinPath(folder, 'velxio-schematic.svg');
    const target = await vscode.window.showSaveDialog({
      defaultUri,
      filters: { 'SVG image': ['svg'] },
      saveLabel: 'Save Schematic',
    });
    if (target) await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(svg));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`Velxio could not save the schematic: ${message}`);
  }
}
