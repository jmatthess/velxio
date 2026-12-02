// .vlx custom editor, in a real VS Code (run with VELXIO_E2E_HOOKS=1):
//  - opening the .vlx shows the Velxio canvas by default, with its board,
//    parts and wires, and does not dirty the document;
//  - a canvas edit dirties it; undo / redo / revert / save behave; the saved
//    file re-opens with the change;
//  - "Reopen with Text Editor" gives the velxio-project language;
//  - Run builds the embedded sketch on the backend and runs it in the editor
//    (skipped with VELXIO_E2E_SKIP_RUN=1);
//  - diagram.json opens in the optional diagram editor.
// Env: VELXIO_E2E_OUT, VELXIO_E2E_VLX (copy of a .vlx), VELXIO_E2E_DIAGRAM
// (a diagram.json in a project folder), VELXIO_E2E_TIMEOUT_S.
const fs = require('fs');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, step = 200) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}

exports.run = async function run() {
  const out = process.env.VELXIO_E2E_OUT || 'velxio-e2e-vlx.json';
  const vlxPath = process.env.VELXIO_E2E_VLX;
  const diagramPath = process.env.VELXIO_E2E_DIAGRAM;
  const timeout = Number(process.env.VELXIO_E2E_TIMEOUT_S || 900) * 1000;
  const r = { steps: [] };
  const step = (name, ok, extra = {}) => { r.steps.push({ name, ok: !!ok, ...extra }); };
  const t0 = Date.now();
  try {
    const ext = vscode.extensions.getExtension('your-publisher.velxio-simulator');
    const api = await ext.activate();
    const uri = vscode.Uri.file(vlxPath);
    const original = JSON.parse(fs.readFileSync(vlxPath, 'utf-8'));

    // 1. Plain "open" picks the custom editor (priority default).
    await vscode.commands.executeCommand('vscode.open', uri);
    const tab = await until(() => {
      const t = vscode.window.tabGroups.activeTabGroup.activeTab;
      return t && t.input instanceof vscode.TabInputCustom ? t : null;
    }, 15000);
    step('opens in custom editor by default', tab && tab.input.viewType === 'velxio.vlxEditor', { viewType: tab && tab.input.viewType });

    // 2. The canvas shows the project.
    await until(() => api.canvasSessions().some((s) => s.uri === uri.toString()), 20000);
    const p0 = await until(async () => {
      try {
        const p = await api.canvasRequest(uri, 'vlxPayload');
        return p.components.length > 0 ? p : null;
      } catch { return null; }
    }, 30000, 500);
    const b0 = p0 && p0.boards.find((b) => b.id === p0.activeBoardId);
    step('canvas loaded board, parts and wires', p0 && b0 && b0.boardKind === original.boards[0].boardKind
      && p0.components.length === original.components.length && p0.wires.length === original.wires.length,
    { board: b0 && b0.boardKind, components: p0 && p0.components.length, wires: p0 && p0.wires.length,
      expected: { components: original.components.length, wires: original.wires.length } });
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    await sleep(3000);
    step('opening does not dirty the document', doc && !doc.isDirty);

    // 2b. Regression: a middle-button pan (also one that starts on the board
    // or a part) only pans — no edit, no dirty marker, no reload — and a
    // later edit + undo keeps the pan. (The canvas's own edit used to come
    // back as an "external" change on a CRLF .vlx, reloading the canvas and
    // resetting the view to 0,0.)
    {
      const view = () => api.canvasRequest(uri, 'testView');
      const sess = () => api.canvasSessions().find((s) => s.uri === uri.toString());
      const xy = (v) => (/translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(v.transform) || []).slice(1).map(Number);
      const v0 = await view();
      const s0 = { ...sess() };
      let expected = xy(v0);
      for (const on of ['canvas', 'board', 'part']) {
        api.canvasTestPan(uri, 120, 60, on);
        expected = [expected[0] + 120, expected[1] + 60];
        await sleep(1500);
        const v = await view();
        const [x, y] = xy(v);
        step(`middle-button pan from ${on} pans and stays`, x === expected[0] && y === expected[1] && !doc.isDirty
          && v.loads === v0.loads && v.edits === v0.edits && sess().documentsSent === s0.documentsSent,
        { transform: v.transform, expected, loads: v.loads, edits: v.edits, documentsSent: sess().documentsSent, dirty: doc.isDirty });
      }
      const pMid = await api.canvasRequest(uri, 'vlxPayload');
      step('pan moved no board or part', JSON.stringify(pMid.boards.map((b) => [b.x, b.y])) === JSON.stringify(p0.boards.map((b) => [b.x, b.y]))
        && JSON.stringify(pMid.components.map((c) => [c.x, c.y])) === JSON.stringify(p0.components.map((c) => [c.x, c.y])));
      api.canvasTestMove(uri, 40, 20);
      await until(() => doc.isDirty, 10000);
      await sleep(1500);
      const vm = await view();
      step('canvas edit keeps the pan and is not echoed back', xy(vm)[0] === expected[0] && xy(vm)[1] === expected[1]
        && sess().documentsSent === s0.documentsSent && vm.loads === v0.loads,
      { transform: vm.transform, documentsSent: sess().documentsSent, loads: vm.loads });
      await vscode.commands.executeCommand('undo');
      await until(() => !doc.isDirty, 5000);
      await sleep(1500);
      const vu = await view();
      const pu0 = await api.canvasRequest(uri, 'vlxPayload');
      step('undo reloads the canvas but keeps the pan', !doc.isDirty && xy(vu)[0] === expected[0] && xy(vu)[1] === expected[1]
        && pu0.components[0].x === p0.components[0].x,
      { transform: vu.transform, loads: vu.loads });
    }

    // 3. Canvas edit → dirty; undo → clean; redo → dirty.
    const c0 = p0.components[0];
    api.canvasTestMove(uri, 40, 20);
    await until(() => doc.isDirty, 10000);
    const edited = JSON.parse(doc.getText());
    const c1 = edited.components.find((c) => c.id === c0.id);
    step('canvas edit dirties the document', doc.isDirty && c1 && c1.x === c0.x + 40 && c1.y === c0.y + 20,
      { before: { x: c0.x, y: c0.y }, after: c1 && { x: c1.x, y: c1.y } });

    await vscode.commands.executeCommand('undo');
    await until(() => !doc.isDirty, 5000);
    const pu = await until(async () => {
      const p = await api.canvasRequest(uri, 'vlxPayload');
      const c = p.components.find((x) => x.id === c0.id);
      return c && c.x === c0.x ? p : null;
    }, 8000, 300);
    step('undo restores document and canvas', !doc.isDirty && !!pu);

    await vscode.commands.executeCommand('redo');
    await until(() => doc.isDirty, 5000);
    const pr = await until(async () => {
      const p = await api.canvasRequest(uri, 'vlxPayload');
      const c = p.components.find((x) => x.id === c0.id);
      return c && c.x === c0.x + 40 ? p : null;
    }, 8000, 300);
    step('redo re-applies to document and canvas', doc.isDirty && !!pr);

    // 4. Save writes the .vlx.
    await vscode.commands.executeCommand('workbench.action.files.save');
    await until(() => !doc.isDirty, 5000);
    const saved = JSON.parse(fs.readFileSync(vlxPath, 'utf-8'));
    const cs = saved.components.find((c) => c.id === c0.id);
    step('save writes the change to disk', !doc.isDirty && cs && cs.x === c0.x + 40,
      { format: saved.format, version: saved.version, projectName: saved.name, components: saved.components.length, wires: saved.wires.length });
    // No runtime state leaked into the file.
    step('saved file keeps sources and parts', saved.fileGroups && JSON.stringify(saved.fileGroups) === JSON.stringify(original.fileGroups)
      && saved.components.length === original.components.length && saved.wires.length === original.wires.length);

    // 5. Revert drops an unsaved edit, in the document and on the canvas.
    api.canvasTestMove(uri, 100, 0);
    await until(() => doc.isDirty, 10000);
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await until(() => !doc.isDirty, 5000);
    const pv = await until(async () => {
      const p = await api.canvasRequest(uri, 'vlxPayload');
      const c = p.components.find((x) => x.id === c0.id);
      return c && c.x === c0.x + 40 ? p : null;
    }, 8000, 300);
    step('revert restores the saved state', !doc.isDirty && !!pv);

    // 6. Close and re-open: the saved change is there.
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await until(() => !api.canvasSessions().some((s) => s.uri === uri.toString()), 5000);
    await vscode.commands.executeCommand('vscode.open', uri);
    const p2 = await until(async () => {
      try {
        const p = await api.canvasRequest(uri, 'vlxPayload');
        return p.components.length > 0 ? p : null;
      } catch { return null; }
    }, 30000, 500);
    const c2 = p2 && p2.components.find((c) => c.id === c0.id);
    step('re-open shows the saved change', c2 && c2.x === c0.x + 40, { x: c2 && c2.x });

    // 7. Text fallback.
    await vscode.commands.executeCommand('vscode.openWith', uri, 'default');
    const textEditor = await until(() => {
      const e = vscode.window.activeTextEditor;
      return e && e.document.uri.toString() === uri.toString() ? e : null;
    }, 10000);
    step('reopen as text editor works', !!textEditor, { languageId: textEditor && textEditor.document.languageId });
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

    // 8. diagram.json → optional diagram editor.
    if (diagramPath) {
      const d = vscode.Uri.file(diagramPath);
      await vscode.commands.executeCommand('vscode.open', d);
      await sleep(1500);
      const t = vscode.window.tabGroups.activeTabGroup.activeTab;
      step('diagram.json opens as text by default', t && t.input instanceof vscode.TabInputText);
      await vscode.commands.executeCommand('velxio.openInVelxio', d);
      const pd = await until(async () => {
        try {
          const p = await api.canvasRequest(d, 'vlxPayload');
          return p.boards.length > 0 ? p : null;
        } catch { return null; }
      }, 30000, 500);
      step('Open in Velxio shows diagram.json on the canvas', !!pd,
        { board: pd && pd.boards[0] && pd.boards[0].boardKind, components: pd && pd.components.length, wires: pd && pd.wires.length });
      if (pd) {
        await sleep(1000);
        const xy = (v) => (/translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(v.transform) || []).slice(1).map(Number);
        const before = xy(await api.canvasRequest(d, 'testView'));
        api.canvasTestPan(d, 100, 50, 'board');
        await sleep(1500);
        const after = await api.canvasRequest(d, 'testView');
        const pAfter = await api.canvasRequest(d, 'vlxPayload');
        step('diagram editor: middle-button pan from the board pans and stays',
          xy(after)[0] === before[0] + 100 && xy(after)[1] === before[1] + 50
          && pAfter.boards[0].x === pd.boards[0].x && pAfter.boards[0].y === pd.boards[0].y,
          { transform: after.transform, before });
      }
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }

    // 8a. Extract to folder, then show the extracted diagram.json on the canvas.
    {
      const path = require('path');
      const w = vscode.window;
      const im = w.showInformationMessage;
      w.showInformationMessage = async () => undefined; // do not open the folder
      try {
        await vscode.commands.executeCommand('velxio.extractVlx', uri);
      } finally {
        w.showInformationMessage = im;
      }
      const dir = path.join(path.dirname(vlxPath), path.basename(vlxPath, '.vlx'));
      const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
      const toml = files.includes('velxio.toml') ? fs.readFileSync(path.join(dir, 'velxio.toml'), 'utf-8') : '';
      step('extract writes sources, diagram.json, velxio.toml', files.includes('sketch.ino') && files.includes('diagram.json') && /xiao-esp32c6/.test(toml), { files });
      const d = vscode.Uri.file(path.join(dir, 'diagram.json'));
      await vscode.commands.executeCommand('velxio.openInVelxio', d);
      const pd = await until(async () => {
        try {
          const p = await api.canvasRequest(d, 'vlxPayload');
          return p.components.length > 0 ? p : null;
        } catch { return null; }
      }, 30000, 500);
      step('extracted diagram.json shows the same circuit', pd && pd.components.length === original.components.length
        && pd.wires.length === original.wires.length && pd.boards[0].boardKind === original.boards[0].boardKind,
      { board: pd && pd.boards[0].boardKind, components: pd && pd.components.length, wires: pd && pd.wires.length });
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }

    // 8b. Example from the gallery → an unsaved .vlx with the example in it.
    if (process.env.VELXIO_E2E_EXAMPLE) {
      await vscode.commands.executeCommand('velxio.openExample', process.env.VELXIO_E2E_EXAMPLE, 'Example Test');
      const exDoc = await until(() => {
        const d = vscode.workspace.textDocuments.find((x) => x.uri.scheme === 'untitled' && x.uri.path.endsWith('.vlx'));
        if (!d) return null;
        try {
          const j = JSON.parse(d.getText());
          return j.boards && j.boards.length > 0 ? { d, j } : null;
        } catch { return null; }
      }, 30000, 500);
      step('example opens as an unsaved .vlx', exDoc && exDoc.d.isDirty, exDoc ? {
        board: exDoc.j.boards[0].boardKind, components: exDoc.j.components.length, wires: exDoc.j.wires.length,
        files: Object.values(exDoc.j.fileGroups).flat().map((f) => f.name),
      } : {});
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }

    // 9. Run from the custom editor.
    if (process.env.VELXIO_E2E_SKIP_RUN !== '1') {
      await vscode.commands.executeCommand('vscode.open', uri);
      await until(() => api.canvasSessions().some((s) => s.uri === uri.toString()), 20000);
      await api.canvasRequest(uri, 'vlxPayload');
      const tRun = Date.now();
      await vscode.commands.executeCommand('velxio.run');
      const running = await until(() => api.canvasSessions().find((s) => s.uri === uri.toString() && s.running), timeout, 1000);
      const serial = await until(() => api.serialOutput().length > 0 ? api.serialOutput() : null, 60000, 1000);
      step('Run builds and runs in the .vlx editor', !!running, {
        secs: Math.round((Date.now() - tRun) / 1000), serial: (serial || '').slice(0, 600),
      });
      // A running simulation (LED state flips) must not dirty the document.
      await sleep(4000);
      const docRun = vscode.workspace.textDocuments.find((x) => x.uri.toString() === uri.toString());
      step('running does not dirty the document', docRun && !docRun.isDirty);
      await vscode.commands.executeCommand('velxio.stop');
    }
  } catch (err) {
    r.error = String(err && err.stack ? err.stack : err);
  }
  r.secs = Math.round((Date.now() - t0) / 1000);
  r.ok = !r.error && r.steps.every((s) => s.ok);
  fs.writeFileSync(out, JSON.stringify(r, null, 2));
};
