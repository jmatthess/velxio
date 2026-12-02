/**
 * .vlx ⇄ folder.
 *
 *  Extract: the .vlx's active board becomes a normal Velxio folder — its
 *  sources, diagram.json (the web app's Wokwi exporter, run in the canvas),
 *  custom-chip sources, libraries.txt and velxio.toml — so the build,
 *  IntelliSense and git all see plain files.
 *
 *  Export: a workspace folder becomes a .vlx — the canvas the side panel shows
 *  for it (the web app's .vlx exporter) with the folder's sources as the
 *  board's files.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { BoardKind } from './types';

export interface WokwiExport {
  diagram: unknown;
  board: string;
  language: string;
  files: Array<{ name: string; content: string }>;
  chipFiles: Array<{ name: string; content: string }>;
  libraries: string[];
}

export interface VlxPayload {
  format: 'velxio-project';
  version: number;
  exportedAt: string;
  name?: string;
  boards: Array<{ id: string; boardKind: string; activeFileGroupId: string; languageMode?: string; [k: string]: unknown }>;
  fileGroups: Record<string, Array<{ name: string; content: string }>>;
  activeBoardId: string | null;
  [k: string]: unknown;
}

/** Write `data` (from a vlx canvas) into `dir`. Returns the files written. */
export function writeExtractedProject(dir: string, data: WokwiExport): string[] {
  const written: string[] = [];
  const put = (name: string, content: string) => {
    const target = path.resolve(dir, name);
    if (!target.startsWith(path.resolve(dir) + path.sep)) throw new Error(`Refusing to write outside the folder: ${name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
    written.push(name);
  };
  for (const f of data.files) put(f.name, f.content);
  for (const f of data.chipFiles) put(f.name, f.content);
  put('diagram.json', JSON.stringify(data.diagram, null, 2) + '\n');
  if (data.libraries.length > 0) put('libraries.txt', data.libraries.join('\n') + '\n');
  const language = data.language && data.language !== 'arduino' ? `language = "${data.language}"\n` : '';
  put('velxio.toml', `[velxio]\nversion = 1\nboard = "${data.board}"\n${language}`);
  return written;
}

/** Ask where to extract `vlx` (default: a sibling folder named after it). */
export async function pickExtractFolder(vlx: vscode.Uri): Promise<string | null> {
  const base = path.basename(vlx.fsPath, path.extname(vlx.fsPath)).replace(/[^\w.-]+/g, '-') || 'velxio-project';
  let dir = path.join(path.dirname(vlx.fsPath), base);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `${dir} already exists and is not empty.`,
      { modal: true, detail: 'Files with the same names are overwritten; other files are left alone.' },
      'Overwrite', 'Choose Another Folder',
    );
    if (choice === 'Choose Another Folder') {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true, canSelectFiles: false, openLabel: 'Extract Here',
        defaultUri: vscode.Uri.file(path.dirname(vlx.fsPath)),
      });
      if (!picked?.[0]) return null;
      dir = picked[0].fsPath;
    } else if (choice !== 'Overwrite') {
      return null;
    }
  }
  return dir;
}

/** Offer to open a folder that was just created. */
export async function offerOpenFolder(dir: string, message: string): Promise<void> {
  const choice = await vscode.window.showInformationMessage(message, 'Open Folder', 'Open in New Window', 'Reveal in Explorer');
  const uri = vscode.Uri.file(dir);
  if (choice === 'Open Folder') await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: false });
  if (choice === 'Open in New Window') await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
  if (choice === 'Reveal in Explorer') await vscode.commands.executeCommand('revealFileInOS', uri);
}

/**
 * A .vlx for the workspace project at `root`: the canvas payload with the
 * folder's own sources as the active board's files.
 */
export function workspacePayload(
  canvas: VlxPayload,
  root: string,
  board: BoardKind,
  language: string,
  files: Array<{ name: string; content: string }>,
): VlxPayload {
  const payload: VlxPayload = { ...canvas, name: path.basename(root), exportedAt: new Date().toISOString() };
  let active = payload.boards.find((b) => b.id === payload.activeBoardId) ?? payload.boards[0];
  if (!active) {
    active = { id: board, boardKind: board, x: 100, y: 100, activeFileGroupId: `group-${board}` };
    payload.boards = [active];
    payload.activeBoardId = board;
  }
  if (language !== 'arduino') active.languageMode = language;
  payload.fileGroups = { ...payload.fileGroups, [active.activeFileGroupId]: files };
  return payload;
}
