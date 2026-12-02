/**
 * The Velxio activity-bar view: the current project (board, language,
 * backend), its files, the example gallery and the common actions.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectConfig } from './ProjectConfig';
import { BOARD_LABELS, type BoardKind } from './types';
import type { BackendState } from './BackendManager';

interface ExampleEntry {
  id: string;
  title: string;
  category: string;
  board: string;
  language: string;
  description: string;
}

type Node =
  | { kind: 'section'; id: 'project' | 'files' | 'examples' | 'actions' }
  | { kind: 'exampleGroup'; category: string }
  | { kind: 'leaf'; item: vscode.TreeItem };

const SECTION_LABELS = { project: 'Project', files: 'Files', examples: 'Examples', actions: 'Actions' } as const;

export class VelxioView implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private examples: ExampleEntry[] | null = null;

  constructor(
    private readonly extensionPath: string,
    private readonly projectRoot: () => string | null,
    private readonly backendState: () => BackendState,
  ) {}

  refresh(): void {
    this.changed.fire(undefined);
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'leaf') return node.item;
    if (node.kind === 'exampleGroup') {
      const n = this.loadExamples().filter((e) => e.category === node.category).length;
      const item = new vscode.TreeItem(capitalize(node.category), vscode.TreeItemCollapsibleState.Collapsed);
      item.description = String(n);
      item.iconPath = new vscode.ThemeIcon('folder-library');
      return item;
    }
    const state = node.id === 'examples'
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.Expanded;
    const item = new vscode.TreeItem(SECTION_LABELS[node.id], state);
    item.id = `velxio.section.${node.id}`;
    return item;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      return (['project', 'files', 'examples', 'actions'] as const).map((id) => ({ kind: 'section', id }));
    }
    if (node.kind === 'exampleGroup') {
      return this.loadExamples()
        .filter((e) => e.category === node.category)
        .map((e) => leaf(e.title, {
          description: BOARD_LABELS[e.board as BoardKind] ?? e.board,
          tooltip: e.description,
          icon: 'circuit-board',
          command: { command: 'velxio.openExample', title: 'Open Example', arguments: [e.id, e.title] },
        }));
    }
    if (node.kind !== 'section') return [];
    switch (node.id) {
      case 'project': return this.projectItems();
      case 'files': return this.fileItems();
      case 'examples': {
        const cats = [...new Set(this.loadExamples().map((e) => e.category))];
        if (cats.length === 0) return [leaf('No examples in this build', { icon: 'info' })];
        return cats.map((category) => ({ kind: 'exampleGroup', category }));
      }
      case 'actions': return [
        leaf('New Project…', { icon: 'new-folder', command: { command: 'velxio.newProject', title: '' } }),
        leaf('Run Simulation', { icon: 'play', command: { command: 'velxio.run', title: '' } }),
        leaf('Stop Simulation', { icon: 'debug-stop', command: { command: 'velxio.stop', title: '' } }),
        leaf('Open Simulator', { icon: 'circuit-board', command: { command: 'velxio.openSimulator', title: '' } }),
        leaf('Export Workspace as .vlx…', { icon: 'export', command: { command: 'velxio.exportWorkspaceVlx', title: '' } }),
        leaf('Refresh IntelliSense', { icon: 'refresh', command: { command: 'velxio.refreshIntelliSense', title: '' } }),
        leaf('Set Up WSL Backend', { icon: 'tools', command: { command: 'velxio.setupWslBackend', title: '' } }),
      ];
    }
  }

  private projectItems(): Node[] {
    const root = this.projectRoot();
    const backend = this.backendState();
    const backendItem = leaf(`Backend: ${backend}`, {
      icon: backend === 'ready' ? 'pass' : backend === 'error' ? 'error' : backend === 'starting' ? 'sync~spin' : 'circle-outline',
      command: { command: 'velxio.backendMenu', title: '' },
      tooltip: 'Restart the backend or show its log',
    });
    if (!root) {
      return [
        leaf('No Velxio project open', { icon: 'info', tooltip: 'Open a folder with a sketch, diagram.json, velxio.toml or Cargo.toml, or open a .vlx file.' }),
        backendItem,
      ];
    }
    const cfg = new ProjectConfig(root);
    const board = cfg.getBoard();
    return [
      leaf(path.basename(root), { icon: 'root-folder', tooltip: root }),
      leaf(`Board: ${BOARD_LABELS[board] ?? board}`, {
        icon: 'circuit-board', command: { command: 'velxio.selectBoard', title: '' }, tooltip: 'Change board',
      }),
      leaf(`Language: ${cfg.getLanguageMode()}`, { icon: 'code' }),
      backendItem,
    ];
  }

  private async fileItems(): Promise<Node[]> {
    const root = this.projectRoot();
    const folders = vscode.workspace.workspaceFolders ?? [];
    const nodes: Node[] = [];
    const seen = new Set<string>();
    const add = (uri: vscode.Uri, icon?: string) => {
      if (seen.has(uri.fsPath)) return;
      seen.add(uri.fsPath);
      const rel = root && uri.fsPath.startsWith(root) ? path.relative(root, uri.fsPath) : vscode.workspace.asRelativePath(uri);
      const item = new vscode.TreeItem(uri, vscode.TreeItemCollapsibleState.None);
      item.label = rel.split(path.sep).join('/');
      if (icon) item.iconPath = new vscode.ThemeIcon(icon);
      item.command = { command: 'vscode.open', title: 'Open', arguments: [uri] };
      item.contextValue = path.extname(uri.fsPath) === '.vlx' ? 'velxioVlx' : undefined;
      nodes.push({ kind: 'leaf', item });
    };
    if (root) {
      for (const name of ['diagram.json', 'velxio.toml', 'Cargo.toml']) {
        const p = path.join(root, name);
        if (fs.existsSync(p)) add(vscode.Uri.file(p));
      }
      const sources = await vscode.workspace.findFiles(
        new vscode.RelativePattern(root, '{*.ino,*.h,*.hpp,*.c,*.cpp,*.py,src/**/*.rs,src/**/*.{h,cpp,c}}'),
        '{**/target/**,**/node_modules/**,**/.git/**,**/build/**}', 50,
      );
      for (const u of sources.sort((a, b) => a.fsPath.localeCompare(b.fsPath))) add(u);
    }
    if (folders.length > 0) {
      const vlx = await vscode.workspace.findFiles('**/*.vlx', '{**/node_modules/**,**/.git/**}', 50);
      for (const u of vlx.sort((a, b) => a.fsPath.localeCompare(b.fsPath))) add(u, 'circuit-board');
    }
    if (nodes.length === 0) nodes.push(leaf('No project files', { icon: 'info' }));
    return nodes;
  }

  private loadExamples(): ExampleEntry[] {
    if (this.examples) return this.examples;
    try {
      const file = path.join(this.extensionPath, 'dist', 'examples-index.json');
      this.examples = JSON.parse(fs.readFileSync(file, 'utf-8')) as ExampleEntry[];
    } catch {
      this.examples = [];
    }
    return this.examples;
  }
}

function leaf(
  label: string,
  opts: { icon?: string; description?: string; tooltip?: string; command?: vscode.Command } = {},
): Node {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  if (opts.icon) item.iconPath = new vscode.ThemeIcon(opts.icon);
  if (opts.description) item.description = opts.description;
  if (opts.tooltip) item.tooltip = opts.tooltip;
  if (opts.command) item.command = opts.command;
  return { kind: 'leaf', item };
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
