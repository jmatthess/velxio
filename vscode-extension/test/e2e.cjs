// End-to-end check inside a real VS Code window (extension host).
//
//   Code.exe --user-data-dir <tmp> --extensions-dir <tmp> \
//     --extensionDevelopmentPath=<vscode-extension> \
//     --extensionTestsPath=<vscode-extension>/test/e2e.cjs <project folder>
//
// Env: VELXIO_E2E_OUT (result JSON path), VELXIO_E2E_EXPECT (text the
// simulated firmware must print, default "on"), VELXIO_E2E_TIMEOUT_S.
// Runs "Velxio: Run Simulation" on the opened folder (backend start, compile,
// panel load, start), waits for the expected serial text to arrive from the
// webview, stops, and writes what happened.
const fs = require('fs');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async function run() {
  const out = process.env.VELXIO_E2E_OUT || 'velxio-e2e.json';
  const expect = process.env.VELXIO_E2E_EXPECT || 'on';
  const timeoutMs = Number(process.env.VELXIO_E2E_TIMEOUT_S || 600) * 1000;
  const t0 = Date.now();
  const result = { ok: false };
  try {
    const ext = vscode.extensions.getExtension('your-publisher.velxio-simulator');
    if (!ext) throw new Error('extension not found');
    const api = await ext.activate();
    await vscode.commands.executeCommand('velxio.run');
    result.runReturnedAfterS = (Date.now() - t0) / 1000;
    while (Date.now() - t0 < timeoutMs && !api.serialOutput().includes(expect)) await sleep(500);
    await sleep(3000); // let a few more cycles through
    const serial = api.serialOutput();
    result.ok = serial.includes(expect);
    result.secs = (Date.now() - t0) / 1000;
    result.apiBase = api.apiBase();
    result.serialHead = serial.slice(0, 1500);
    result.serialTail = serial.slice(-400);
    await vscode.commands.executeCommand('velxio.stop');
    await sleep(1000);
  } catch (err) {
    result.error = String(err && err.stack ? err.stack : err);
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
};
