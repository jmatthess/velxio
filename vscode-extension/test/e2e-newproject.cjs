// Drive "Velxio: New Project" with scripted answers (the dialogs are
// replaced on the extension's own vscode API object), for an Arduino Uno
// sketch and a Rust XIAO ESP32-C6 project, and record what was written.
// Env: VELXIO_E2E_OUT, VELXIO_E2E_PARENT (folder to create projects in).
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

exports.run = async function run() {
  const out = process.env.VELXIO_E2E_OUT || 'velxio-e2e-newproject.json';
  const parent = process.env.VELXIO_E2E_PARENT;
  const result = { projects: {} };
  const w = vscode.window;
  const orig = { qp: w.showQuickPick, od: w.showOpenDialog, ib: w.showInputBox, im: w.showInformationMessage };
  const scenarios = [
    { name: 'np_uno', kind: 'Arduino sketch', board: 'arduino-uno' },
    { name: 'np_c6', kind: 'Arduino sketch', board: 'xiao-esp32c6' },
    { name: 'np-rust', kind: 'Rust (esp-hal) for XIAO ESP32-C6' },
  ];
  try {
    await vscode.extensions.getExtension('your-publisher.velxio-simulator').activate();
    for (const s of scenarios) {
      w.showQuickPick = async (items) => {
        const list = await items;
        return list.find((i) => i.label === s.kind || (s.board && i.board === s.board));
      };
      w.showOpenDialog = async () => [vscode.Uri.file(parent)];
      w.showInputBox = async () => s.name;
      w.showInformationMessage = async () => undefined; // do not open the folder
      await vscode.commands.executeCommand('velxio.newProject');
      const root = path.join(parent, s.name);
      const list = (dir, base = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? (e.name === 'target' ? [] : list(path.join(dir, e.name), path.join(base, e.name))) : [path.join(base, e.name)]);
      const r = { files: fs.existsSync(root) ? list(root) : [] };
      for (const f of ['velxio.toml', 'diagram.json', '.vscode/settings.json', '.vscode/extensions.json']) {
        const p = path.join(root, f);
        if (fs.existsSync(p)) r[f] = fs.readFileSync(p, 'utf-8');
      }
      const props = path.join(root, '.vscode', 'c_cpp_properties.json');
      if (fs.existsSync(props)) {
        const c = JSON.parse(fs.readFileSync(props, 'utf-8')).configurations.find((x) => x.name === 'Velxio');
        r.cppConfig = { name: c.name, includes: c.includePath.length, forced: c.forcedInclude };
      }
      result.projects[s.name] = r;
    }
  } catch (err) {
    result.error = String(err && err.stack ? err.stack : err);
  } finally {
    Object.assign(w, { showQuickPick: orig.qp, showOpenDialog: orig.od, showInputBox: orig.ib, showInformationMessage: orig.im });
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
};
