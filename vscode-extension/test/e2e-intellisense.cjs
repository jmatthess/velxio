// IntelliSense check inside a real VS Code window (see e2e.cjs for how to launch).
//
// Env: VELXIO_E2E_OUT (result JSON), VELXIO_E2E_FILES (comma-separated paths
// relative to the opened folder to open in editors), VELXIO_E2E_CONTROL
// (a file that MUST get a diagnostic — proves the language server really
// analysed the folder), VELXIO_E2E_TIMEOUT_S.
// Runs "Velxio: Refresh IntelliSense", opens the files, waits for the
// language server's diagnostics and records every one of them.
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async function run() {
  const out = process.env.VELXIO_E2E_OUT || 'velxio-e2e-intellisense.json';
  const timeoutMs = Number(process.env.VELXIO_E2E_TIMEOUT_S || 600) * 1000;
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const files = (process.env.VELXIO_E2E_FILES || '').split(',').filter(Boolean);
  const control = process.env.VELXIO_E2E_CONTROL;
  const t0 = Date.now();
  const result = { ok: false, files: {} };
  try {
    const ext = vscode.extensions.getExtension('your-publisher.velxio-simulator');
    await ext.activate();
    if (!process.env.VELXIO_E2E_SKIP_REFRESH) await vscode.commands.executeCommand('velxio.refreshIntelliSense');
    result.generatedAfterS = (Date.now() - t0) / 1000;
    const props = path.join(root, '.vscode', 'c_cpp_properties.json');
    if (fs.existsSync(props)) {
      const cfg = JSON.parse(fs.readFileSync(props, 'utf-8')).configurations.find((c) => c.name === 'Velxio');
      result.config = { name: cfg.name, includes: cfg.includePath.length, defines: cfg.defines.length,
        forcedInclude: cfg.forcedInclude, intelliSenseMode: cfg.intelliSenseMode, cppStandard: cfg.cppStandard,
        sampleInclude: cfg.includePath[1] };
    }
    const settings = path.join(root, '.vscode', 'settings.json');
    if (fs.existsSync(settings)) result.settings = JSON.parse(fs.readFileSync(settings, 'utf-8'));

    const uris = [];
    for (const rel of [...files, ...(control ? [control] : [])]) {
      const uri = vscode.Uri.file(path.join(root, rel));
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
      uris.push(uri);
    }
    // Wait until the control file has its diagnostic, then for things to settle.
    const controlUri = control ? vscode.Uri.file(path.join(root, control)) : null;
    while (Date.now() - t0 < timeoutMs) {
      if (controlUri && vscode.languages.getDiagnostics(controlUri).length > 0) break;
      await sleep(1000);
    }
    result.controlSeenAfterS = (Date.now() - t0) / 1000;
    // Re-show each file so it is the active one at least once, then settle.
    for (const uri of uris) {
      await vscode.window.showTextDocument(uri, { preview: false });
      await sleep(8000);
    }
    await sleep(15000);
    for (const uri of uris) {
      const rel = path.relative(root, uri.fsPath);
      result.files[rel] = vscode.languages.getDiagnostics(uri).map((d) => ({
        severity: ['error', 'warning', 'info', 'hint'][d.severity], source: d.source,
        line: d.range.start.line + 1, message: d.message,
      }));
    }
    const errs = files.flatMap((f) => (result.files[path.normalize(f)] || []).filter((d) => d.severity === 'error'));
    result.controlDiagnostics = controlUri ? vscode.languages.getDiagnostics(controlUri).length : null;
    result.ok = errs.length === 0 && (!controlUri || result.controlDiagnostics > 0);
    result.secs = (Date.now() - t0) / 1000;
  } catch (err) {
    result.error = String(err && err.stack ? err.stack : err);
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
};
