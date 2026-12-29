import { circle, ellipse, polygon, roundedRect } from './canvasHitGeometry';

type Box = readonly [number, number, number, number];
type Shape = ReturnType<typeof circle>;

const box = ([l, t, r, b]: Box, corner = 4) => roundedRect(l - 2, t - 2, r - l + 4, b - t + 4, corner);
const disc = ([l, t, r, b]: Box) => circle((l + r) / 2, (t + b) / 2, Math.max(r - l, b - t) / 2 + 2);
const diamond = ([l, t, r, b]: Box) => polygon([[(l + r) / 2, t - 2], [r + 2, (t + b) / 2],
  [(l + r) / 2, b + 2], [l - 2, (t + b) / 2]], 2);
const down = ([l, t, r, b]: Box) => polygon([[l - 2.5, t - 2], [r + 2.5, t - 2], [(l + r) / 2, b + 2.3]], 1.8);
const kite = ([l, t, r, b]: Box) => polygon([[(l + r) / 2, t - 2], [r + 2, t + 7], [(l + r) / 2, b + 2], [l - 2, t + 7]], 2);
const stem = ([l, t, r, b]: Box, foot: number) => polygon([[l - 2, t - 2], [r + 2, t - 2],
  [r + 2, t + 6], [foot + 4, b + 2], [foot - 4, b + 2], [l - 2, t + 6]], 1);

const crate = diamond([-17, -17, 16, 16]);
const diamondStandard = diamond([-17, -16, 15, 17]);
const protocol = box([-14, -9, 12, 10], 11.5);
const facility = box([-15, -13, 13, 14]);
const roundTerminal = disc([-15, -14, 14, 15]);
const framedTerminal = box([-15, -14, 14, 15]);

// Authored at the 50 CSS px marker size. These match the approved desktop atlas;
// hit testing distinguishes the 1.75 px outer allowance from the solid interior.
export const framelessHits: ReadonlyMap<string, Shape> = new Map<string, Shape>(Object.entries({
  crate_i: crate, crate_ii: crate, crate_iii: crate, cratesurprise: crate, cratelocked: crate,
  delta_bot: diamondStandard, aero_salvage: diamondStandard, protocol_space: diamondStandard, ew_terminal: diamondStandard,
  talosite: polygon([[-19, -15], [15.5, -15], [-0.5, 17]], 1.7),
  protocol_dl: protocol, protocol_dl_ii: protocol,
  gear_template: polygon([[-16, -8], [-10, -14], [15, -14], [15, 10], [10, 15], [-16, 15]], 2),
  repair_logic: diamond([-13, -12, 12, 13]),
  gather: polygon([[0, -16], [16, 11], [-16, 11]], 2.2),
  guiding_butterflies: ellipse(-0.75, 0.25, 21.5, 11.75, -40),
  rift_pillars_brace: disc([-12, -11, 11, 12]),
  temporary_energy_alluvium: down([-16, -14, 15, 12]),
  energy_alluvium: kite([-16, -17, 15, 13]),
  re_crisis: kite([-18, -16, 17, 14]),
  exploration_level: polygon([[-0.5, -18], [18, 0], [-0.5, 18], [-18, 0]], 1.5),
  tp_point: circle(0, 0, 14.5),
  tp_platform: disc([-15, -13, 13, 14]),
  stock_redistrib: polygon([[-1, -18], [17, 0.5], [11, 15], [-1, 19], [-13, 15], [-19, 0.5]], 2),
  depot_node: roundTerminal, env_monitoring: roundTerminal, recycling_stn: disc([-16, -14, 14, 15]),
  control_nexus: framedTerminal, reception_room: framedTerminal,
  etchspace_salvage: polygon([[-12, -18], [10, -18], [17, 0.5], [10, 19], [-12, 19], [-19, 0.5]], 2.2),
  guest_terminal: facility, protocol_singularity: facility, operator_contact_panel: facility,
  tower_of_trails: facility, stock_redistribution_terminal: facility,
  zipline_pylon: stem([-9, -12, 8, 12], -0.5),
  rope: stem([-10, -12, 8, 12], 3),
  // Registered but not currently placed. Use the packaged art where it exists.
  athletic_race: diamondStandard,
  pac: disc([-16, -16, 16, 16]),
  sub_pac: polygon([[-14, -17], [-6, -17], [-5, -12], [17, -12], [18, 17], [-19, 17], [-20, 0], [-12, -8]], 2),
  tactical_training_cabin: diamond([-16, -14, 14, 15]),
  mission: roundedRect(-15, -15, 30, 30, 6),
}));
export const companionHits: ReadonlyMap<string, Shape> = new Map<string, Shape>(Object.entries({
  ore_spot: polygon([[34, -17], [45, -5], [44, 15], [23, 15], [23, 1]], 2),
  gas_spot: roundedRect(24, -12, 23, 25, 9),
  plant_spot: ellipse(36, 0, 12, 14),
  mine_spot: polygon([[27, -13], [45, -13], [49, 0], [45, 13], [27, 13], [23, 0]], 2),
}));
