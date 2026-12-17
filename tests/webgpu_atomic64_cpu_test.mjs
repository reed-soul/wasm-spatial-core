// CPU reference for examples/webgpu-atomic64-lab (no WASM, no GPU).
// Run: node tests/webgpu_atomic64_cpu_test.mjs

import {
  EMPTY_PACKED,
  TIE_RULE,
  binsToLoHi,
  compareBins,
  cpuSplat,
  expectedFixtureWinners,
  fixtureWinnersMatch,
  generateSyntheticPoints,
  makeOverlapFixture,
  packU64,
  unpackU64,
} from '../examples/webgpu-atomic64-lab/splat.mjs';

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const packed = packU64(7, 10);
assert(packed === 0x0000000a00000007n, `pack layout, got 0x${packed.toString(16)}`);
const u = unpackU64(packed);
assert(u.id === 7 && u.depth === 10, `unpack ${JSON.stringify(u)}`);

const near = packU64(99, 5);
const far = packU64(1, 9);
assert(near < far, 'smaller depth must be a smaller u64');

const tieA = packU64(2, 50);
const tieB = packU64(9, 50);
assert(tieA < tieB, `tie: smaller id wins (${TIE_RULE})`);

const fixture = makeOverlapFixture();
const { bins } = cpuSplat(fixture, 8, 4);
const fx = fixtureWinnersMatch(bins, 8);
assert(fx.ok, `fixture winners: ${JSON.stringify(fx.mismatches)}`);
for (const exp of expectedFixtureWinners()) {
  const got = unpackU64(bins[exp.y * 8 + exp.x]);
  assert(got.id === exp.id && got.depth === exp.depth, `pixel ${exp.x},${exp.y}`);
}
assert(bins[7] === EMPTY_PACKED, 'untouched bin stays empty');

const points = generateSyntheticPoints(4096, 32, 32, 1);
const cpu = cpuSplat(points, 32, 32);
assert(cpu.occupied > 0, 'synthetic cloud occupies bins');
assert(cpu.overdrawWrites > 0, 'dense patch must overdraw');
const self = compareBins(cpu.bins, binsToLoHi(cpu.bins), 32, 32);
assert(self.ok && self.correctness === 1, 'CPU vs itself');

const overlap = [
  { x: 1, y: 1, depth: 100, id: 50 },
  { x: 1, y: 1, depth: 40, id: 90 },
  { x: 1, y: 1, depth: 40, id: 20 },
];
const o = cpuSplat(overlap, 4, 4);
const w = unpackU64(o.bins[1 * 4 + 1]);
assert(w.id === 20 && w.depth === 40, `overlap winner ${JSON.stringify(w)}`);

console.log('webgpu atomic64 CPU reference: PASS');
console.log(`tie rule: ${TIE_RULE}`);
console.log(`fixture pixels: ${expectedFixtureWinners().length} · synthetic occupied=${cpu.occupied} overdrawWrites=${cpu.overdrawWrites}`);
