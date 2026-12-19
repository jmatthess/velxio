/**
 * MosfetDriverParts.ts — the Adafruit MOSFET Driver (STEMMA JST PH, #5648).
 *
 *  - The board joins its same-named pads: JST-IN = IN, JST-V+ = V+ = LOAD+
 *    (the + terminal), JST-GND = GND, OUT = LOAD- (the - terminal). They are
 *    one node each, so either connector works.
 *  - The switching itself is SPICE-only (componentToSpice `mosfet-driver`).
 *    The part layer only lights the board's two LEDs from their solved
 *    currents: ON (green, on V+) and Sig (red, on the input).
 */
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { useElectricalStore } from '../../store/useElectricalStore';
import { registerInternalNetGroups } from '../../utils/breadboardNets';

/** Internal net of each pad, or null for a pin the board does not have. */
export function mosfetDriverNet(pin: string): 'in' | 'vplus' | 'gnd' | 'out' | null {
  switch (pin) {
    case 'IN':
    case 'JST-IN':
      return 'in';
    case 'V+':
    case 'JST-V+':
    case 'LOAD+':
      return 'vplus';
    case 'GND':
    case 'JST-GND':
      return 'gnd';
    case 'OUT':
    case 'LOAD-':
      return 'out';
    default:
      return null;
  }
}

registerInternalNetGroups('mosfet-driver', mosfetDriverNet, { wiringOnly: false });

/** LED current (A) above which a board LED shows as lit. */
const LIT_A = 2e-4;

PartSimulationRegistry.register('mosfet-driver', {
  attachEvents: (element, _simulator, _getPin, componentId) => {
    const el = element as unknown as { on?: boolean; sig?: boolean };
    const update = () => {
      const { branchCurrents } = useElectricalStore.getState();
      const lit = (led: string) => {
        const i = branchCurrents[`v_${componentId}_${led}_sense`];
        return typeof i === 'number' && Number.isFinite(i) && Math.abs(i) > LIT_A;
      };
      el.on = lit('on');
      el.sig = lit('sig');
    };
    const unsub = useElectricalStore.subscribe((state, prev) => {
      if (state.branchCurrents !== prev.branchCurrents) update();
    });
    update();
    return () => {
      unsub();
      el.on = false;
      el.sig = false;
    };
  },
});
