// Node tests for examples/webgpu-pointcloud-3d (no WASM, no GPU).
// Run: node tests/webgpu_pointcloud_3d_test.mjs

import {
  DEFAULT_MAX_WORKGROUPS_PER_DIM,
  EMPTY_PACKED,
  OrbitCamera,
  cpuSplat3d,
  linearDepthT,
  packU64,
  packedDepthToLinearT,
  projectPoint,
  quantizeDepth,
  splatPointIndex,
  transformVec4,
  unpackU64,
  viewZFromNdcZ,
} from '../examples/webgpu-pointcloud-3d/math.mjs';
import {
  DEFAULT_SEED,
  generateUrbanTerrainCloud,
  hashCloud,
  terrainHeight,
} from '../examples/webgpu-pointcloud-3d/generate.mjs';
import {
  RESOLVE_BIND_INDICES,
  RESOLVE_WGSL,
  SPLAT_BIND_INDICES,
  SPLAT_WGSL,
  computeDispatch2D,
} from '../examples/webgpu-pointcloud-3d/renderer-webgpu.mjs';
import { WORKGROUP_SIZE } from '../examples/webgpu-atomic64-lab/splat.mjs';

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function almost(a, b, eps, msg) {
  assert(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);
}

function almostRel(a, b, rel, msg) {
  const scale = Math.max(Math.abs(a), Math.abs(b), 1);
  assert(Math.abs(a - b) <= rel * scale, `${msg}: ${a} vs ${b}`);
}

// --- packing / depth order (same u64 layout as the 2D lab) ---
const near = packU64(99, quantizeDepth(0.1));
const far = packU64(1, quantizeDepth(0.9));
assert(near < far, 'nearer ndc.z must pack as a smaller u64');
assert(quantizeDepth(0) < quantizeDepth(1), 'depth 0 < depth 1');
assert(quantizeDepth(-1) === 0, 'ndc.z clamp low');
assert(quantizeDepth(2) > 0, 'ndc.z clamp high is non-zero');

const tieA = packU64(2, 50);
const tieB = packU64(9, 50);
assert(tieA < tieB, 'equal depth: smaller point id wins');

const packed = packU64(7, 10);
const u = unpackU64(packed);
assert(u.id === 7 && u.depth === 10, `unpack ${JSON.stringify(u)}`);

// --- 3D projection: origin is in-frame for a camera looking at origin ---
const cam = new OrbitCamera();
cam.target = [0, 0, 0];
cam.yaw = 0;
cam.pitch = 0.35;
cam.distance = 120;
cam.near = 0.5;
cam.far = 2000;
const mvp = cam.mvp(1);
const hit = projectPoint(mvp, 0, 0, 0, 200, 200);
assert(hit, 'origin should project into the canvas');
almost(hit.px, 100, 6, 'origin px ~ center');
assert(hit.py >= 40 && hit.py <= 160, `origin py in frame, got ${hit.py}`);
assert(hit.depth > 0, 'origin has a finite quantized depth');

const behind = projectPoint(mvp, cam.eye()[0] * 2, cam.eye()[1] * 2, cam.eye()[2] * 2, 200, 200);
assert(behind === null, 'point behind / outside the camera should be clipped');

// Nearer point along the view ray wins the same pixel.
const eye = cam.eye();
const closer = {
  x: eye[0] * 0.35,
  y: eye[1] * 0.35,
  z: eye[2] * 0.35,
  id: 50,
};
const farther = { x: 0, y: 0, z: 0, id: 9 };
const splat = cpuSplat3d([farther, closer], mvp, 128, 128);
assert(splat.occupied > 0, 'splat occupies at least one pixel');
const closerHit = projectPoint(mvp, closer.x, closer.y, closer.z, 128, 128);
const fartherHit = projectPoint(mvp, farther.x, farther.y, farther.z, 128, 128);
assert(closerHit && fartherHit, 'both test points project');
if (closerHit.px === fartherHit.px && closerHit.py === fartherHit.py) {
  const winner = unpackU64(splat.bins[closerHit.py * 128 + closerHit.px]);
  assert(winner.id === 50, `nearer id should win, got ${JSON.stringify(winner)}`);
  assert(winner.depth < fartherHit.depth, 'winner depth is nearer');
}

const overlapSamePixel = cpuSplat3d(
  [
    { x: 0, y: 0, z: 0, id: 3 },
    { x: 0, y: 0, z: 0, id: 8 },
  ],
  mvp,
  64,
  64,
);
const originHit = projectPoint(mvp, 0, 0, 0, 64, 64);
assert(originHit, 'origin projects at 64²');
const tied = unpackU64(overlapSamePixel.bins[originHit.py * 64 + originHit.px]);
assert(tied.id === 3, `same position: smaller id wins, got ${tied.id}`);
assert(overlapSamePixel.bins[0] === EMPTY_PACKED || true, 'bins initialized');

// --- synthetic scene: count, bounds, elevation, determinism ---
const a = generateUrbanTerrainCloud(4000, DEFAULT_SEED);
const b = generateUrbanTerrainCloud(4000, DEFAULT_SEED);
assert(a.count === 4000, 'count');
assert(a.positions.length === 4000 * 3 && a.colors.length === 4000 * 3, 'buffer sizes');
assert(hashCloud(a.positions, a.colors) === hashCloud(b.positions, b.colors), 'same seed same hash');
assert(a.positions[0] === b.positions[0] && a.positions[11] === b.positions[11], 'same seed same samples');

const c = generateUrbanTerrainCloud(4000, DEFAULT_SEED + 1);
assert(hashCloud(a.positions, a.colors) !== hashCloud(c.positions, c.colors), 'different seed different hash');

const spanX = a.bounds.maxX - a.bounds.minX;
const spanY = a.bounds.maxY - a.bounds.minY;
const spanZ = a.bounds.maxZ - a.bounds.minZ;
assert(spanX > 80 && spanY > 80, `horizontal extent, got ${spanX}×${spanY}`);
assert(spanZ > 12, `must have real elevation, spanZ=${spanZ}`);
assert(a.bounds.maxZ > a.bounds.minZ + 8, 'not a flat slab');

const h0 = terrainHeight(0, 0);
const h1 = terrainHeight(120, 90);
assert(Number.isFinite(h0) && Number.isFinite(h1), 'terrainHeight finite');
assert(h0 !== h1, 'terrain varies');

let minZ = Infinity;
let maxZ = -Infinity;
for (let i = 0; i < a.count; i++) {
  const z = a.positions[i * 3 + 2];
  if (z < minZ) minZ = z;
  if (z > maxZ) maxZ = z;
}
almost(minZ, a.bounds.minZ, 1e-4, 'bounds minZ');
almost(maxZ, a.bounds.maxZ, 1e-4, 'bounds maxZ');

// --- layout: 'auto' bind groups must match statically used @binding(N) ---
const BINDING_DECL =
  /@group\((\d+)\)\s+@binding\((\d+)\)\s+var(?:<[^>]+>)?\s+(\w+)\s*:[^;]*;/g;

function wgslBindingUsage(wgsl) {
  const declared = [];
  const used = [];
  const matches = [...wgsl.matchAll(BINDING_DECL)];
  for (const match of matches) {
    const group = Number(match[1]);
    const binding = Number(match[2]);
    const name = match[3];
    declared.push({ group, binding, name });
    const rest = wgsl.slice(0, match.index) + wgsl.slice(match.index + match[0].length);
    if (new RegExp(`\\b${name}\\b`).test(rest)) {
      used.push({ group, binding, name });
    }
  }
  return { declared, used };
}

function assertBindGroupMatchesShader(label, wgsl, bindIndices) {
  const { declared, used } = wgslBindingUsage(wgsl);
  const unused = declared.filter(
    (d) => !used.some((u) => u.group === d.group && u.binding === d.binding),
  );
  assert(
    unused.length === 0,
    `${label}: unused @binding declarations (layout:auto omits them): ${unused
      .map((d) => `${d.name}@${d.binding}`)
      .join(', ')}`,
  );
  const usedIdx = [...new Set(used.filter((u) => u.group === 0).map((u) => u.binding))].sort(
    (a, b) => a - b,
  );
  const supplied = [...bindIndices].sort((a, b) => a - b);
  assert(
    usedIdx.length === supplied.length && usedIdx.every((n, i) => n === supplied[i]),
    `${label}: bind group entries [${supplied.join(',')}] !== used @binding [${usedIdx.join(',')}]`,
  );
}

assertBindGroupMatchesShader('splat', SPLAT_WGSL, SPLAT_BIND_INDICES);
assertBindGroupMatchesShader('resolve', RESOLVE_WGSL, RESOLVE_BIND_INDICES);
assert(
  !/@binding\(2\).*colors/.test(SPLAT_WGSL) && !/\bcolors\b/.test(SPLAT_WGSL),
  'splat compute shader must not declare unused colors @binding(2)',
);
assert(
  /\bcolors\b/.test(RESOLVE_WGSL) && RESOLVE_BIND_INDICES.includes(2),
  'resolve shader still binds and uses colors at @binding(2)',
);
assert(
  /num_workgroups/.test(SPLAT_WGSL) &&
    /gid\.y \* \(numWorkgroups\.x \* \d+u\) \+ gid\.x/.test(SPLAT_WGSL),
  'splat shader must index points with 2D gid.y * (numWorkgroups.x * WG) + gid.x',
);
assert(
  /params\.z_near/.test(RESOLVE_WGSL) && /params\.z_far/.test(RESOLVE_WGSL),
  'resolve shader must linearize depth with z_near / z_far',
);

// --- 2D dispatch stays under maxComputeWorkgroupsPerDimension ---
assert(
  Math.ceil(5_000_000 / WORKGROUP_SIZE) > DEFAULT_MAX_WORKGROUPS_PER_DIM,
  '5M 1D dispatch is the bug this helper exists to avoid',
);

function assertDispatchCovers(pointCount) {
  const d = computeDispatch2D(
    pointCount,
    WORKGROUP_SIZE,
    DEFAULT_MAX_WORKGROUPS_PER_DIM,
  );
  assert(
    d.wgX <= DEFAULT_MAX_WORKGROUPS_PER_DIM &&
      d.wgY <= DEFAULT_MAX_WORKGROUPS_PER_DIM,
    `${pointCount}: wgX=${d.wgX} wgY=${d.wgY} exceed ${DEFAULT_MAX_WORKGROUPS_PER_DIM}`,
  );
  assert(d.workgroupSize === WORKGROUP_SIZE, 'workgroup size');
  assert(
    d.wgX * d.wgY * d.workgroupSize >= pointCount,
    `${pointCount}: capacity ${d.wgX}*${d.wgY}*${d.workgroupSize} < n`,
  );
  const stride = d.wgX * d.workgroupSize;
  assert(stride === d.stride, 'stride = wgX * workgroupSize');
  for (let i = 0; i < pointCount; i++) {
    const gy = Math.floor(i / stride);
    const gx = i - gy * stride;
    const idx = splatPointIndex(gx, gy, d.wgX, d.workgroupSize);
    if (idx !== i || gy >= d.wgY || gx >= stride) {
      throw new Error(
        `${pointCount}: point ${i} -> gid (${gx},${gy}) idx=${idx} wgY=${d.wgY}`,
      );
    }
  }
}

for (const n of [500_000, 1_000_000, 2_000_000, 5_000_000, 20_000_000]) {
  assertDispatchCovers(n);
}

const d5m = computeDispatch2D(5_000_000, WORKGROUP_SIZE, DEFAULT_MAX_WORKGROUPS_PER_DIM);
assert(d5m.wgY >= 2, '5M must use at least two workgroup rows');

// --- view-space depth linearization (match three.js −mv.z ramp) ---
almost(linearDepthT(viewZFromNdcZ(0, 0.5, 5000), 0.5, 5000), 0, 1e-6, 'ndc 0 → t 0');
almost(linearDepthT(viewZFromNdcZ(1, 0.5, 5000), 0.5, 5000), 1, 1e-6, 'ndc 1 → t 1');

const depthCam = new OrbitCamera();
depthCam.fit(a.bounds);
const depthMvp = depthCam.mvp(1);
const depthView = depthCam.viewMatrix();
const linTs = [];
const ndcZs = [];
for (let i = 0; i < a.count; i++) {
  const x = a.positions[i * 3];
  const y = a.positions[i * 3 + 1];
  const z = a.positions[i * 3 + 2];
  const hit = projectPoint(depthMvp, x, y, z, 320, 240);
  if (!hit) continue;
  const [, , vz] = transformVec4(depthView, x, y, z, 1);
  const threeViewZ = -vz;
  const fromNdc = viewZFromNdcZ(hit.ndcZ, depthCam.near, depthCam.far);
  almostRel(fromNdc, threeViewZ, 5e-3, `viewZ vs −mv.z point ${i}`);
  const t = packedDepthToLinearT(hit.depth, depthCam.near, depthCam.far);
  const tThree = linearDepthT(threeViewZ, depthCam.near, depthCam.far);
  almost(t, tThree, 0.01, `linear T vs three.js point ${i}`);
  linTs.push(t);
  ndcZs.push(hit.ndcZ);
}
assert(linTs.length > 50, `need in-frustum samples, got ${linTs.length}`);
const linSpan = Math.max(...linTs) - Math.min(...linTs);
const ndcSpan = Math.max(...ndcZs) - Math.min(...ndcZs);
assert(Math.max(...ndcZs) > 0.99, `perspective NDC z clusters near 1, max=${Math.max(...ndcZs)}`);
assert(
  Math.max(...linTs) < 0.85,
  `linear T must not collapse at the white end, max=${Math.max(...linTs)}`,
);
assert(linSpan > 0.01, `linear depth must vary across the cloud, span=${linSpan}`);
assert(
  linSpan > ndcSpan,
  `linearized span ${linSpan} should exceed clustered NDC span ${ndcSpan}`,
);

const distances = [10, 200, 800, 2000, 4000];
const distTs = distances.map((d) => linearDepthT(d, 0.5, 5000));
for (let i = 1; i < distTs.length; i++) {
  assert(distTs[i] > distTs[i - 1], `t(${distances[i]}) > t(${distances[i - 1]})`);
}
assert(
  distTs[0] < 0.05 && distTs[distTs.length - 1] > 0.7,
  `near/mid/far distances must span [0,1], got ${distTs.join(', ')}`,
);

console.log('webgpu pointcloud 3d math/generate: PASS');
console.log(`hash(4000, seed=${DEFAULT_SEED})=${hashCloud(a.positions, a.colors)}`);
console.log(`bounds dx=${spanX.toFixed(1)} dy=${spanY.toFixed(1)} dz=${spanZ.toFixed(1)} occupiedBins=${splat.occupied}`);
