/**
 * "Velxio: New Project" — scaffold an Arduino sketch (any supported board,
 * XIAO ESP32-C6 first) or a Rust esp-hal project for the XIAO ESP32-C6 (from
 * the backend's rust-template), each with velxio.toml, a wired diagram.json
 * and extension recommendations, then open it.
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { BOARD_LABELS, isEsp32Board, type BoardKind } from './types';

/** Board part + the pins a starter LED is wired to (only where the names are known). */
const BOARD_PART: Record<BoardKind, { type: string; id: string; led?: { pin: string; gnd: string } }> = {
  'arduino-uno': { type: 'wokwi-arduino-uno', id: 'uno', led: { pin: '13', gnd: 'GND.1' } },
  'arduino-nano': { type: 'wokwi-arduino-nano', id: 'nano', led: { pin: '13', gnd: 'GND.1' } },
  'arduino-mega': { type: 'wokwi-arduino-mega', id: 'mega', led: { pin: '13', gnd: 'GND.1' } },
  'raspberry-pi-pico': { type: 'wokwi-raspberry-pi-pico', id: 'pico' },
  'pi-pico-w': { type: 'board-velxio-pi-pico-w', id: 'picow' },
  'esp32': { type: 'board-velxio-esp32', id: 'esp' },
  'esp32-s3': { type: 'board-velxio-esp32-s3', id: 'esp' },
  'esp32-c3': { type: 'board-velxio-esp32-c3', id: 'esp' },
  'xiao-esp32-c3': { type: 'board-xiao-esp32-c3', id: 'xiao', led: { pin: 'D2', gnd: 'GND' } },
  'xiao-esp32c6': { type: 'board-xiao-esp32-c6', id: 'xiao', led: { pin: 'D2', gnd: 'GND' } },
  'xiao-esp32-s3': { type: 'board-velxio-xiao-esp32-s3', id: 'xiao', led: { pin: 'D2', gnd: 'GND' } },
  'attiny85': { type: 'wokwi-attiny85', id: 'tiny' },
};

const BOARD_ORDER: BoardKind[] = [
  'xiao-esp32c6', 'xiao-esp32-s3', 'xiao-esp32-c3', 'esp32-c3', 'esp32', 'esp32-s3',
  'arduino-uno', 'arduino-nano', 'arduino-mega', 'raspberry-pi-pico', 'pi-pico-w', 'attiny85',
];

export async function newProject(
  context: vscode.ExtensionContext,
  afterCreate: (root: string) => Promise<void>,
  backendDir: string | null,
): Promise<void> {
  const kind = await vscode.window.showQuickPick(
    [
      { label: 'Arduino sketch', description: 'C++ with the Arduino core of the board you pick', id: 'arduino' },
      { label: 'Rust (esp-hal) for XIAO ESP32-C6', description: 'Cargo project from the Velxio Rust template', id: 'rust', board: 'xiao-esp32c6' as BoardKind },
      { label: 'Rust (esp-hal) for XIAO ESP32-S3', description: 'Same template, Xtensa (esp toolchain)', id: 'rust', board: 'xiao-esp32-s3' as BoardKind },
    ],
    { title: 'Velxio: New Project', placeHolder: 'What kind of project?' },
  );
  if (!kind) return;

  let board: BoardKind = ('board' in kind && kind.board) ? kind.board : 'xiao-esp32c6';
  if (kind.id === 'arduino') {
    const pick = await vscode.window.showQuickPick(
      BOARD_ORDER.map((b) => ({ label: BOARD_LABELS[b], description: b, board: b })),
      { title: 'Velxio: New Project — board', placeHolder: 'Board' },
    );
    if (!pick) return;
    board = pick.board;
  }

  const parent = await vscode.window.showOpenDialog({
    canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
    openLabel: 'Create project here', title: 'Velxio: New Project — parent folder',
  });
  if (!parent?.[0]) return;
  const name = await vscode.window.showInputBox({
    title: 'Velxio: New Project — name',
    value: kind.id === 'rust' ? (board === 'xiao-esp32-s3' ? 'velxio-rust-s3' : 'velxio-rust-c6') : 'velxio_blink',
    validateInput: (v) => /^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(v) ? null
      : 'Letters, digits, _ and - only, starting with a letter.',
  });
  if (!name) return;
  const root = path.join(parent[0].fsPath, name);
  if (fs.existsSync(root) && fs.readdirSync(root).length > 0) {
    void vscode.window.showErrorMessage(`${root} already exists and is not empty.`);
    return;
  }

  try {
    fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
    if (kind.id === 'rust') {
      scaffoldRust(root, backendDir, board);
    } else {
      scaffoldArduino(root, name, board);
    }
    await afterCreate(root);
  } catch (err) {
    void vscode.window.showErrorMessage(`Velxio: could not create the project. ${err instanceof Error ? err.message : err}`);
    return;
  }

  const open = await vscode.window.showInformationMessage(
    `Velxio project created in ${root}.`, 'Open Folder', 'Open in New Window',
  );
  if (open) {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(root), open === 'Open in New Window');
  }
  void context;
}

function scaffoldArduino(root: string, name: string, board: BoardKind): void {
  const part = BOARD_PART[board];
  const ledPin = part.led?.pin ?? 'LED_BUILTIN';
  const baud = isEsp32Board(board) ? 115200 : 9600;
  // Arduino convention: the main sketch has the folder's name.
  fs.writeFileSync(path.join(root, `${name}.ino`), `// ${BOARD_LABELS[board]} — blink + serial (Velxio)
const int LED = ${ledPin};

void setup() {
  Serial.begin(${baud});
  pinMode(LED, OUTPUT);
  Serial.println("Hello from ${BOARD_LABELS[board]}");
}

void loop() {
  digitalWrite(LED, HIGH);
  Serial.println("LED on");
  delay(500);
  digitalWrite(LED, LOW);
  Serial.println("LED off");
  delay(500);
}
`);
  writeCommon(root, board, 'arduino', part.led);
}

function scaffoldRust(root: string, backendDir: string | null, board: BoardKind): void {
  const template = backendDir ? path.join(backendDir, 'app', 'services', 'rust-template') : '';
  if (!template || !fs.existsSync(path.join(template, 'Cargo.toml'))) {
    throw new Error('The Rust template (backend/app/services/rust-template) was not found; check velxio.backendPath.');
  }
  fs.cpSync(template, root, {
    recursive: true,
    filter: (src) => !/[\\/](target|PHASE0\.md)$/.test(src),
  });
  // The package keeps the template's name: its lib crate is `velxio_rust`,
  // which src/bin/main.rs imports by that name.
  writeCommon(root, board, 'rust', { pin: 'D10', gnd: 'GND' });
}

function writeCommon(root: string, board: BoardKind, language: 'arduino' | 'rust', led?: { pin: string; gnd: string }): void {
  fs.writeFileSync(path.join(root, 'velxio.toml'),
    `[velxio]\nversion = 1\nboard = "${board}"\nlanguage = "${language}"\n`);
  const part = BOARD_PART[board];
  const parts: Array<Record<string, unknown>> = [{ type: part.type, id: part.id, top: 0, left: 0, attrs: {} }];
  const connections: Array<[string, string, string, string[]]> = [];
  if (led) {
    parts.push(
      { type: 'wokwi-resistor', id: 'r1', top: -40, left: 160, attrs: { value: '220' } },
      { type: 'wokwi-led', id: 'led1', top: -110, left: 230, attrs: { color: 'red' } },
    );
    connections.push(
      [`${part.id}:${led.pin}`, 'r1:1', 'green', []],
      ['r1:2', 'led1:A', 'green', []],
      ['led1:C', `${part.id}:${led.gnd}`, 'black', []],
    );
  }
  fs.writeFileSync(path.join(root, 'diagram.json'),
    JSON.stringify({ version: 1, author: 'Velxio', editor: 'velxio-vscode', parts, connections }, null, 2) + '\n');
  fs.writeFileSync(path.join(root, '.vscode', 'extensions.json'), JSON.stringify({
    recommendations: language === 'rust' ? ['rust-lang.rust-analyzer'] : ['ms-vscode.cpptools'],
  }, null, 2) + '\n');
}
