/**
 * .vlx custom editor glue: the VS Code text document is the source of truth,
 * the canvas is a view of it.
 *
 *   document text ──setProject──▶ importVlxFile (the web app's importer)
 *   canvas edits  ──projectEdit─▶ buildVlxPayload (the web app's exporter)
 *
 * The extension applies each projectEdit to the document as one edit, so
 * VS Code owns dirty state, save, revert, hot exit and undo/redo; an undo
 * comes back here as a new setProject.
 *
 * Telling edits from noise: loading a project and running a simulation both
 * change the stores without the user editing anything (wire endpoints are
 * recomputed once the parts render; an LED's `state` flips at every GPIO
 * edge). So
 *   - until the user touches the canvas after a load, every store change just
 *     moves the baseline instead of producing an edit, and
 *   - runtime-only component state (the boolean `state` / `value` that
 *     updateComponentState writes) is put back to its loaded value before
 *     comparing and saving.
 */

import { buildVlxPayload, importVlxFile, type VlxPayload } from '@velxio/utils/vlxFile';
import { buildWokwiDiagram, assignChipExportNames } from '@velxio/utils/wokwiZip';
import { useSimulatorStore } from '@velxio/store/useSimulatorStore';
import { useEditorStore } from '@velxio/store/useEditorStore';
import { runEditorCommand } from '@velxio/lib/editorCommands';

type Props = Record<string, unknown>;

let projectName: string | undefined;
/** component id → the runtime keys as loaded (undefined = absent). */
let loadedRuntime = new Map<string, { state: unknown; value: unknown; had: { state: boolean; value: boolean } }>();
let baseline = '';
/**
 * User input counter. A store change becomes an edit only when input
 * happened since the last edit (or load): follow-up changes nobody made —
 * wire endpoints re-settling after a move — then join the baseline instead
 * of becoming a second undo stop.
 */
let inputEpoch = 0;
let consumedEpoch = 0;
let tracking = false;
let timer: number | undefined;
let onEdit: ((text: string) => void) | null = null;

/** Counters for the integration tests (and the log): canvas reloads and edits posted. */
export const syncStats = { loads: 0, edits: 0 };

/** Start reporting canvas edits (vlx mode only). */
export function startProjectTracking(post: (text: string) => void): void {
  if (tracking) return;
  tracking = true;
  onEdit = post;
  // A pointer, key or drop inside the canvas is what separates an edit from
  // the stores settling after a load.
  const mark = () => { inputEpoch++; };
  // pointerup closes a drag (its last position is an edit of its own).
  for (const ev of ['pointerdown', 'pointerup', 'keydown', 'drop', 'input', 'change']) {
    window.addEventListener(ev, mark, { capture: true });
  }
  const schedule = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(checkForEdit, 350);
  };
  useSimulatorStore.subscribe((s, prev) => {
    if (s.groupMoveInProgress) return;
    if (prev.groupMoveInProgress || s.components !== prev.components || s.wires !== prev.wires || s.boards !== prev.boards) {
      schedule();
    }
  });
  useEditorStore.subscribe((s, prev) => {
    if (s.fileGroups !== prev.fileGroups) schedule();
  });
}

function stripRuntime(components: VlxPayload['components']): VlxPayload['components'] {
  return components.map((c) => {
    const props = (c.properties ?? {}) as Props;
    if (typeof props.state !== 'boolean') return c;
    const loaded = loadedRuntime.get(c.id);
    const next: Props = { ...props };
    for (const key of ['state', 'value'] as const) {
      if (loaded?.had[key]) next[key] = loaded[key];
      else delete next[key];
    }
    return { ...c, properties: next } as typeof c;
  });
}

/** The current project as a .vlx payload, runtime state removed. */
export function currentPayload(): VlxPayload {
  const p = buildVlxPayload({ name: projectName });
  return { ...p, components: stripRuntime(p.components) };
}

function keyOf(p: VlxPayload): string {
  return JSON.stringify({ ...p, exportedAt: '' });
}

/** Compare the stores with the last known document state; post an edit if the user changed it. */
export function checkForEdit(): void {
  window.clearTimeout(timer);
  if (!tracking || useSimulatorStore.getState().groupMoveInProgress) return;
  const payload = currentPayload();
  const key = keyOf(payload);
  if (key === baseline) return;
  baseline = key;
  if (inputEpoch === consumedEpoch) return;
  consumedEpoch = inputEpoch;
  syncStats.edits++;
  onEdit?.(JSON.stringify(payload, null, 2));
}

let viewFitted = false;

/**
 * Fit the view to the circuit on the FIRST load of this webview only. A later
 * reload (undo, revert, an edit in the text editor) keeps the user's pan and
 * zoom.
 */
export function fitViewOnce(): void {
  if (viewFitted) return;
  viewFitted = true;
  window.setTimeout(() => runEditorCommand('view.reset'), 450);
}

let loadedOnce = false;

/**
 * Replace the canvas with the project in `text` (a .vlx document), unless the
 * canvas already shows exactly that project (ignoring formatting, line endings
 * and exportedAt) — then nothing is reloaded. Returns null when skipped.
 */
export async function loadProjectText(text: string): Promise<VlxPayload | null> {
  if (loadedOnce) {
    let incoming: unknown = null;
    try { incoming = JSON.parse(text); } catch { /* importVlxFile reports it */ }
    if (incoming && typeof incoming === 'object' && keyOf(incoming as VlxPayload) === keyOf(currentPayload())) {
      return null;
    }
  }
  const file = new File([text], 'project.vlx', { type: 'application/json' });
  const payload = await importVlxFile(file);
  loadedOnce = true;
  syncStats.loads++;
  projectName = payload.name;
  loadedRuntime = new Map();
  for (const c of payload.components) {
    const props = (c.properties ?? {}) as Props;
    loadedRuntime.set(c.id, {
      state: props.state,
      value: props.value,
      had: { state: 'state' in props, value: 'value' in props },
    });
  }
  // Whatever the stores settle to from here on is the document, not an edit.
  consumedEpoch = inputEpoch;
  baseline = '';
  fitViewOnce();
  return payload;
}

/** Load a gallery example (an untitled .vlx naming it) and report it as the document's content. */
export async function loadExampleById(id: string): Promise<string> {
  const [{ getExampleById }, { loadExample }] = await Promise.all([
    import('@velxio/data/examples'),
    import('@velxio/utils/loadExample'),
  ]);
  const example = getExampleById(id);
  if (!example) throw new Error(`Example "${id}" is not in this build.`);
  projectName = example.title;
  loadedRuntime = new Map();
  await loadExample(example);
  loadedOnce = true;
  fitViewOnce();
  // The example IS the new content: post it as an edit right away.
  inputEpoch++;
  baseline = '';
  window.setTimeout(checkForEdit, 800);
  return example.title;
}

/** diagram.json (+ chip sources, libraries) for the active board, via the web app's Wokwi exporter. */
export function currentWokwiExport(): {
  diagram: unknown;
  board: string;
  language: string;
  files: Array<{ name: string; content: string }>;
  chipFiles: Array<{ name: string; content: string }>;
  libraries: string[];
} {
  const sim = useSimulatorStore.getState();
  const board = sim.boards.find((b) => b.id === sim.activeBoardId) ?? sim.boards[0];
  if (!board) throw new Error('The project has no board.');
  const components = stripRuntime(sim.components as unknown as VlxPayload['components']);
  const diagram = buildWokwiDiagram(
    components as unknown as Parameters<typeof buildWokwiDiagram>[0],
    sim.wires,
    board.boardKind,
    { x: board.x, y: board.y },
    board.id,
    sim.boards.map((b) => b.id).filter((id) => id !== board.id),
  );
  const chipNames = assignChipExportNames(components as unknown as Parameters<typeof assignChipExportNames>[0]);
  const chipFiles: Array<{ name: string; content: string }> = [];
  for (const c of components) {
    const name = chipNames.get(c.id);
    if (!name) continue;
    const props = (c.properties ?? {}) as Props;
    if (props.sourceC) chipFiles.push({ name: `${name}.chip.c`, content: String(props.sourceC) });
    if (props.chipJson) chipFiles.push({ name: `${name}.chip.json`, content: String(props.chipJson) });
  }
  const files = (useEditorStore.getState().fileGroups[board.activeFileGroupId] ?? [])
    .map((f) => ({ name: f.name, content: f.content }));
  return {
    diagram,
    board: board.boardKind,
    language: board.languageMode ?? 'arduino',
    files,
    chipFiles,
    libraries: board.libraries ?? [],
  };
}
