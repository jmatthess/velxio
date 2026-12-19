/**
 * PowerParts.ts — power modules whose board joins some of their pins.
 *
 *  - `boost-converter`: the MT3608-style adjustable boost module. IN- and
 *    OUT- are the same copper on the board (the common ground), so they are
 *    one node. The conversion itself is SPICE-only (componentToSpice,
 *    simulation/boostConverter.ts); there is nothing digital to attach.
 */
import { registerInternalNetGroups } from '../../utils/breadboardNets';

/** The module's ground pads: one node. */
export const BOOST_GND_PINS = ['VIN-', 'VOUT-'] as const;

registerInternalNetGroups(
  'boost-converter',
  (pin) => ((BOOST_GND_PINS as readonly string[]).includes(pin) ? 'gnd' : null),
  { wiringOnly: false },
);
