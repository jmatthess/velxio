/**
 * What this server's QEMU libraries can run (review M5).
 *
 * `GET /api/simulation/capabilities` (backend/app/services/qemu_capabilities.py)
 * lists the machines the libraries provide, with ROM presence and the C6
 * revision. A stock image can list the XIAO ESP32-C6 while its
 * libqemu-riscv32 has no esp32c6-picsimlab machine; the board pickers badge
 * such a board instead of letting the user discover a dead simulation.
 *
 * Fetched once per page and cached. An older backend (404), a network error or
 * a machine the document does not mention all mean "assume supported": no
 * badge.
 */

import { useEffect, useState } from 'react';
import { getApiBase } from '../lib/apiBase';
import { getProBoard } from '../lib/proBoardRegistry';
import { esp32SpecForBoard } from '../types/esp32Chips';

export interface QemuMachineCapability {
  available: boolean;
  library?: string;
  rom?: boolean;
  revision?: number;
  buses?: boolean;
  ledc_waveform?: boolean;
}

export interface QemuCapabilities {
  machines?: Record<string, QemuMachineCapability>;
  boards?: Record<string, string>;
}

let cached: Promise<QemuCapabilities | null> | null = null;
let resolved: QemuCapabilities | null = null;

/** The capability document, or null when the backend does not offer one. */
export function fetchQemuCapabilities(): Promise<QemuCapabilities | null> {
  if (!cached) {
    cached = (async () => {
      try {
        const res = await fetch(`${getApiBase()}/simulation/capabilities`);
        if (!res.ok) return null;
        const doc = (await res.json()) as QemuCapabilities;
        return doc && typeof doc === 'object' ? doc : null;
      } catch {
        return null;
      }
    })().then((doc) => {
      resolved = doc;
      return doc;
    });
  }
  return cached;
}

/** Test hook: forget the cached document. */
export function resetQemuCapabilitiesCache(): void {
  cached = null;
  resolved = null;
}

/** The QEMU machine an OSS board runs on, or null (non-QEMU, overlay-owned). */
export function qemuMachineForBoard(kind: string): string | null {
  // An overlay that owns the kind may run it on its own engine: it decides.
  if (getProBoard(kind)) return null;
  return esp32SpecForBoard(kind)?.qemuMachine ?? null;
}

/**
 * Why `kind` cannot run on this server, as a tooltip, or null when it can (or
 * when the server does not say).
 */
export function boardMachineIssue(caps: QemuCapabilities | null, kind: string): string | null {
  const machine = qemuMachineForBoard(kind);
  if (!caps || !machine) return null;
  const entry = caps.machines?.[machine];
  if (!entry || entry.available !== false) return null;
  const lib = entry.library ?? (esp32SpecForBoard(kind)?.riscv ? 'riscv32' : 'xtensa');
  const rom = entry.rom === false ? ' and its ROM file' : '';
  return `Not available on this server: needs a libqemu-${lib} with the ${machine} machine${rom} — see docs/BUILD-QEMU.md`;
}

/** React: the capability document (null until loaded, or when absent). */
export function useQemuCapabilities(): QemuCapabilities | null {
  const [caps, setCaps] = useState<QemuCapabilities | null>(resolved);
  useEffect(() => {
    let live = true;
    fetchQemuCapabilities().then((doc) => {
      if (live) setCaps(doc);
    });
    return () => {
      live = false;
    };
  }, []);
  return caps;
}
