// @vitest-environment jsdom
/**
 * Seeed XIAO ESP32-C6 (kind `xiao-esp32c6`): registered, buildable, wired.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import '../components/velxio-components/Esp32Element';
import {
  BOARD_KIND_FQBN,
  BOARD_KIND_LABELS,
  BOARD_ONBOARD_LEDS,
  BOARD_SUPPORTS_ESPIDF,
  BOARD_SUPPORTS_MICROPYTHON,
  BOARD_SUPPORTS_RUST,
  boardSupportsLanguageMode,
  fqbnForLanguage,
} from '../types/board';
import { toQemuBoardType } from '../simulation/Esp32Bridge';
import { boardPinToNumber } from '../utils/boardPinMapping';
import { railOf } from '../simulation/buses/storeResolver';
import { boardSize } from '../utils/boardGeometry';
import { exampleProjects } from '../data/examples';
import { isOnlineOnlyAdSuppressed, ONLINE_ONLY_BOARD_ADS } from '../lib/onlineOnlyBoards';
import { getBoardPinFunctions } from '../simulation/buses/pinFunctions';
import '../simulation/buses/boardPinTables';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useEditorStore } from '../store/useEditorStore';
import { loadExample } from '../utils/loadExample';
import { RUST_TEMPLATE_FILES } from '../data/rustTemplate.generated';

const KIND = 'xiao-esp32c6' as const;

/** Seeed wiki pinout: pad -> GPIO. */
const PADS: Record<string, number> = {
  D0: 0,
  D1: 1,
  D2: 2,
  D3: 21,
  D4: 22,
  D5: 23,
  D6: 16,
  D7: 17,
  D8: 19,
  D9: 20,
  D10: 18,
};

function pinInfoOf(): Array<{ name: string; x: number; y: number }> {
  const el = document.createElement('velxio-esp32') as HTMLElement & {
    pinInfo?: Array<{ name: string; x: number; y: number }>;
  };
  el.setAttribute('board-kind', KIND);
  document.body.appendChild(el);
  const pins = el.pinInfo ?? [];
  el.remove();
  return pins;
}

describe('XIAO ESP32-C6 registration', () => {
  it('has a label, the Arduino FQBN and the onboard LED on GPIO15 (active LOW)', () => {
    expect(BOARD_KIND_LABELS[KIND]).toBe('Seeed XIAO ESP32-C6');
    expect(BOARD_KIND_FQBN[KIND]).toBe('esp32:esp32:XIAO_ESP32C6');
    expect(fqbnForLanguage(KIND, 'rust')).toBe('esp32:esp32:XIAO_ESP32C6');
    expect(BOARD_ONBOARD_LEDS[KIND]).toEqual([{ id: 'led', kind: 'gpio', pin: 15, activeLow: true }]);
  });

  it('allows ESP-IDF, Rust and MicroPython', () => {
    expect(BOARD_SUPPORTS_ESPIDF.has(KIND)).toBe(true);
    expect(BOARD_SUPPORTS_RUST.has(KIND)).toBe(true);
    expect(BOARD_SUPPORTS_MICROPYTHON.has(KIND)).toBe(true);
    expect(boardSupportsLanguageMode(KIND, 'rust')).toBe(true);
    expect(boardSupportsLanguageMode(KIND, 'espidf')).toBe(true);
    expect(boardSupportsLanguageMode(KIND, 'micropython')).toBe(true);
  });

  it('runs on the esp32-c6 QEMU machine', () => {
    expect(toQemuBoardType(KIND)).toBe('esp32-c6');
  });

  it('suppresses the online-only advert because the id is a registered kind', () => {
    const ad = ONLINE_ONLY_BOARD_ADS.find((a) => a.id === KIND);
    if (ad) expect(ad.id in BOARD_KIND_LABELS || isOnlineOnlyAdSuppressed(ad.id)).toBe(true);
  });

  it('has a canvas size and a bus pin table', () => {
    expect(boardSize(KIND)).toEqual({ w: 91, h: 117 });
    const t = getBoardPinFunctions(KIND);
    expect(t).toBeDefined();
    expect(t!.pins[22]?.some((f) => f.bus === 'i2c' && f.signal === 'sda')).toBe(true);
    expect(t!.pins[23]?.some((f) => f.bus === 'i2c' && f.signal === 'scl')).toBe(true);
    expect(t!.pins[16]?.some((f) => f.bus === 'uart' && f.signal === 'tx')).toBe(true);
  });
});

describe('XIAO ESP32-C6 pins', () => {
  it('pinInfo carries every pad name, the rails and sane coordinates', () => {
    const info = pinInfoOf();
    const names = info.map((p) => p.name);
    for (const pad of Object.keys(PADS)) expect(names).toContain(pad);
    for (const rail of ['3V3', 'GND', '5V', 'BAT+', 'BAT-']) expect(names).toContain(rail);
    for (const p of info) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(91);
      expect(p.y).toBeGreaterThan(0);
      expect(p.y).toBeLessThan(117);
    }
  });

  it('every pad resolves to the GPIO the Seeed wiki lists; rails resolve to none', () => {
    for (const [pad, gpio] of Object.entries(PADS)) {
      expect(boardPinToNumber(KIND, pad)).toBe(gpio);
    }
    expect(boardPinToNumber(KIND, 'GND')).toBe(-1);
    expect(boardPinToNumber(KIND, '3V3')).toBe(-1);
    expect(boardPinToNumber(KIND, 'BAT+')).toBe(-1);
    expect(boardPinToNumber(KIND, 'BAT-')).toBe(-1);
  });

  it('the battery pads are drawn and the fabric sees BAT- as ground, BAT+ as supply', () => {
    const el = document.createElement('velxio-esp32');
    el.setAttribute('board-kind', KIND);
    document.body.appendChild(el);
    const drawn = [...el.shadowRoot!.querySelectorAll('[data-pad]')].map((d) =>
      d.getAttribute('data-pad'),
    );
    el.remove();
    expect(drawn).toEqual(['BAT+', 'BAT-']);
    expect(railOf('BAT-')).toBe('gnd');
    expect(railOf('BAT+')).toBe('vcc');
  });

  it('other XIAO boards gain no battery pads', () => {
    const el = document.createElement('velxio-esp32');
    el.setAttribute('board-kind', 'xiao-esp32-c3');
    document.body.appendChild(el);
    expect(el.shadowRoot!.querySelectorAll('[data-pad]').length).toBe(0);
    el.remove();
  });
});

describe('XIAO ESP32-C6 examples', () => {
  beforeEach(() => {
    useSimulatorStore.setState({ boards: [], components: [], wires: [] } as never);
  });

  it('every wire endpoint on the board is a real pin', () => {
    const pins = new Set(pinInfoOf().map((p) => p.name));
    for (const id of ['xiao-esp32c6-blink', 'xiao-esp32c6-rust-blink']) {
      const ex = exampleProjects.find((e) => e.id === id)!;
      expect(ex, id).toBeDefined();
      expect(ex.boardType).toBe(KIND);
      for (const w of ex.wires ?? [])
        for (const e of [w.start, w.end])
          if (e.componentId === KIND) expect(pins.has(e.pinName), `${id}:${e.pinName}`).toBe(true);
    }
  });

  it('the Arduino blink uses D10/GPIO18 and the active-LOW GPIO15 LED', () => {
    const ex = exampleProjects.find((e) => e.id === 'xiao-esp32c6-blink')!;
    expect(ex.code).toContain('#define LED_EXT 18');
    expect(ex.code).toContain('#define LED_USER 15');
    expect(ex.wires!.some((w) => w.start.pinName === 'D10' || w.end.pinName === 'D10')).toBe(true);
  });

  it('starts every language with a one-second blink on the built-in LED', () => {
    const sim = useSimulatorStore.getState();
    const id = sim.addBoard(KIND, 50, 50, 'c6-with-custom-id');
    const editor = useEditorStore.getState();
    for (const [mode, pin, delay] of [
      ['arduino', 'LED_BUILTIN', 'delay(1000)'],
      ['micropython', 'Pin(15, Pin.OUT)', 'time.sleep(1)'],
      ['espidf', 'GPIO_NUM_15', 'pdMS_TO_TICKS(1000)'],
      ['rust', 'peripherals.GPIO15', 'delay.delay_millis(1000)'],
    ] as const) {
      sim.setBoardLanguageMode(id, mode);
      const board = useSimulatorStore.getState().boards.find((b) => b.id === id)!;
      expect(board.languageMode).toBe(mode);
      const [main] = editor.getGroupFiles(board.activeFileGroupId);
      expect(main.content).toContain(pin);
      expect(main.content).toContain(delay);
      if (mode === 'rust') {
        expect(main.content).not.toContain('interrupt');
        expect(main.content.trimEnd().split('\n').length).toBeLessThanOrEqual(20);
        expect(useEditorStore.getState().openGroupFileIds[board.activeFileGroupId]).toEqual([main.id]);
      }
    }
    editor.deleteFileGroup('group-c6-with-custom-id');
  });

  it('the Rust example seeds the stock Rust template, in Rust mode', async () => {
    const ex = exampleProjects.find((e) => e.id === 'xiao-esp32c6-rust-blink')!;
    expect(ex.languageMode).toBe('rust');
    expect(ex.files!.map((f) => f.name)).toEqual(RUST_TEMPLATE_FILES.map((f) => f.path));
    await loadExample(ex);
    const board = useSimulatorStore.getState().boards.find((b) => b.boardKind === KIND)!;
    expect(board.languageMode).toBe('rust');
    const ed = useEditorStore.getState();
    expect(ed.files.find((f) => f.id === ed.activeFileId)?.name).toBe('src/bin/main.rs');
  });

  it('the Arduino example loads onto the XIAO C6', async () => {
    const ex = exampleProjects.find((e) => e.id === 'xiao-esp32c6-blink')!;
    await loadExample(ex);
    expect(useSimulatorStore.getState().boards.some((b) => b.boardKind === KIND)).toBe(true);
  });
});
