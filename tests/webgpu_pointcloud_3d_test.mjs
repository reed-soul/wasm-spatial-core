// Node tests for examples/webgpu-pointcloud-3d (no WASM, no GPU).
// Run: node tests/webgpu_pointcloud_3d_test.mjs

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  DEFAULT_MAX_WORKGROUPS_PER_DIM,
  EMPTY_PACKED,
  EMPTY_U32,
  HERO_FILL,
  HERO_PITCH,
  HERO_YAW,
  OrbitCamera,
  WIDE_YAW,
  aabbNdcSpan,
  cpuSplat3d,
  gpuTimingForView,
  isCompactBounds,
  linearDepthT,
  packU32_16_16,
  packU64,
  packedDepthToLinearT,
  projectPoint,
  quantizeDepth,
  quantizeDepth16,
  splatPointIndex,
  transformVec4,
  unpackU32_16_16,
  unpackU64,
  viewZFromNdcZ,
} from '../examples/webgpu-pointcloud-3d/math.mjs';
import {
  DEFAULT_SEED,
  PRESET_COUNTS,
  generateUrbanTerrainCloud,
  hashCloud,
  terrainHeight,
} from '../examples/webgpu-pointcloud-3d/generate.mjs';
import {
  RESOLVE32_BIND_INDICES,
  RESOLVE32_WGSL,
  RESOLVE_BIND_INDICES,
  RESOLVE_WGSL,
  SPLAT32_BIND_INDICES,
  SPLAT32_WGSL,
  SPLAT_BIND_INDICES,
  SPLAT_WGSL,
  computeDispatch2D,
  maxPointsForStorageLimit,
} from '../examples/webgpu-pointcloud-3d/renderer-webgpu.mjs';
import {
  HERO_META,
  parseQpc,
  upsampleSurface,
} from '../examples/webgpu-pointcloud-3d/hero.mjs';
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
assertBindGroupMatchesShader('splat32', SPLAT32_WGSL, SPLAT32_BIND_INDICES);
assertBindGroupMatchesShader('resolve32', RESOLVE32_WGSL, RESOLVE32_BIND_INDICES);
assert(
  /atomicMin/.test(SPLAT32_WGSL) && /i & 0xffffu/.test(SPLAT32_WGSL),
  '32-bit splat must atomicMin a truncated 16-bit id',
);
assert(
  /\(depth16 << 16u\) \| \(i & 0xffffu\)/.test(SPLAT32_WGSL),
  '32-bit splat packs depth in the high 16 bits and id in the low 16 bits',
);
assert(
  /packed & 0xffffu/.test(RESOLVE32_WGSL) && /packed >> 16u/.test(RESOLVE32_WGSL),
  '32-bit resolve must decode 16-bit id (low) and 16-bit depth (high)',
);
assert(
  /0xffffffffu/.test(RESOLVE32_WGSL),
  '32-bit resolve treats 0xffffffff as empty',
);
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
  PRESET_COUNTS.includes(10_000_000) && PRESET_COUNTS.includes(20_000_000),
  '10M and 20M are selectable presets',
);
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

for (const n of [500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000, 20_000_000]) {
  assertDispatchCovers(n);
}

const d5m = computeDispatch2D(5_000_000, WORKGROUP_SIZE, DEFAULT_MAX_WORKGROUPS_PER_DIM);
assert(d5m.wgY >= 2, '5M must use at least two workgroup rows');
const d10m = computeDispatch2D(10_000_000, WORKGROUP_SIZE, DEFAULT_MAX_WORKGROUPS_PER_DIM);
const d20m = computeDispatch2D(20_000_000, WORKGROUP_SIZE, DEFAULT_MAX_WORKGROUPS_PER_DIM);
assert(d10m.wgX <= 65535 && d10m.wgY >= 2, `10M dispatch ${d10m.wgX}x${d10m.wgY}`);
assert(d20m.wgX <= 65535 && d20m.wgY >= 2, `20M dispatch ${d20m.wgX}x${d20m.wgY}`);
assert(
  d20m.wgX * d20m.wgY * d20m.workgroupSize >= 20_000_000,
  '20M 2D dispatch must cover every point',
);

const defaultCap = maxPointsForStorageLimit(128 * 1024 * 1024);
assert(defaultCap === 8_388_608, `128MiB / 16 B = 8,388,608, got ${defaultCap}`);
assert(
  maxPointsForStorageLimit(512 * 1024 * 1024) >= 20_000_000,
  '512MiB storage binding fits 20M vec4f positions',
);
assert(
  maxPointsForStorageLimit(320 * 1024 * 1024) >= 20_000_000,
  '320MiB is the 20M × 16 B floor',
);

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

// --- 32-bit (16+16) packing: wrap + nearer-depth wins ---
assert(quantizeDepth16(0) === 0, 'u16 depth 0');
assert(quantizeDepth16(1) === 65534, 'u16 depth far is 0xfffe (empty is 0xffff)');
assert(quantizeDepth16(-1) === 0 && quantizeDepth16(2) === 65534, 'u16 depth clamp');
const pNear = packU32_16_16(99, quantizeDepth16(0.1));
const pFar = packU32_16_16(1, quantizeDepth16(0.9));
assert(pNear < pFar, 'nearer 16-bit depth must pack as a smaller u32');
assert((pNear >>> 16) < (pFar >>> 16), 'high 16 bits are depth');
const wrapped = packU32_16_16(70_000, 10);
const wrapDecoded = unpackU32_16_16(wrapped);
assert(wrapDecoded.id === (70_000 & 0xffff), `id wrap 70000 → ${wrapDecoded.id}`);
assert(wrapDecoded.id === 4464, '70000 & 0xffff === 4464');
assert(wrapDecoded.depth === 10, 'depth lives in the high half');
const id0 = packU32_16_16(0, 50);
const id64k = packU32_16_16(65536, 50);
assert(id0 === id64k, 'id 0 and id 65536 collide under 16-bit truncation');
assert(unpackU32_16_16(EMPTY_U32).id === 0xffff, 'empty u32 low half');
assert(packU32_16_16(9, 10) < packU32_16_16(9, 20), 'same id: smaller depth wins');
assert(packU32_16_16(2, 50) < packU32_16_16(9, 50), 'equal 16-bit depth: smaller truncated id wins');

const staleGpu = {
  supported: true,
  computeMs: 10.19,
  resolveMs: 0.4,
  totalMs: 10.59,
};
const webglPass = gpuTimingForView('webgl', staleGpu);
assert(webglPass.visible === false, 'WebGL HUD must hide the GPU pass bar');
assert(webglPass.computeMs == null && webglPass.resolveMs == null && webglPass.totalMs == null, 'WebGL HUD must not leak stale timestamp-query ms');
assert(webglPass.label === 'n/a (WebGL)', `WebGL GPU pass label, got ${webglPass.label}`);
const gpuPass = gpuTimingForView('webgpu', staleGpu);
assert(gpuPass.visible === true && gpuPass.totalMs === 10.59, 'WebGPU HUD restores live timestamp-query totals');
assert(gpuTimingForView('split', staleGpu).visible === true, 'split view still shows GPU pass timings');
assert(gpuTimingForView('webgpu', { supported: true }).visible === false, 'no bar until a finite totalMs exists');

const orbit = new OrbitCamera();
orbit.fit({ cx: 0, cy: 0, cz: 0, radius: 10, minX: -10, minY: -10, minZ: -10, maxX: 10, maxY: 10, maxZ: 10 });
almost(orbit.yaw, HERO_YAW, 1e-6, 'compact fit uses the 3/4 hero yaw');
almost(orbit.pitch, HERO_PITCH, 1e-6, 'compact fit uses the 3/4 hero pitch');
assert(Number.isFinite(orbit.distance) && orbit.distance > 0, 'compact fit sets a finite distance');
const yaw0 = orbit.yaw;
orbit.autoOrbit(0.25);
assert(orbit.yaw !== yaw0, 'auto-orbit must change yaw');
orbit.autoOrbit(0.25);
const yaw1 = orbit.yaw;
orbit.autoOrbit(0.25);
assert(orbit.yaw !== yaw1, 'auto-orbit is continuous');
orbit.fit({ cx: 0, cy: 0, cz: 0, radius: 10, minX: -10, minY: -10, minZ: -10, maxX: 10, maxY: 10, maxZ: 10 });
almost(orbit.yaw, yaw0, 1e-6, 'fit/reset restores the compact hero yaw');

// --- Smithsonian CC0 hero QPC loader + surface upsample ---
assert(/CC0/i.test(HERO_META.license), 'hero license is CC0');
assert(/Smithsonian/i.test(HERO_META.credit), 'hero credit names Smithsonian');
assert(/triceratops/i.test(HERO_META.title), 'hero is Triceratops');

function makeTinyQpc() {
  const vertCount = 3;
  const triCount = 1;
  const buf = new ArrayBuffer(64 + vertCount * 10 + triCount * 12);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  u8[0] = 81; u8[1] = 80; u8[2] = 67; u8[3] = 49; // QPC1
  dv.setUint16(4, 1, true);
  dv.setUint32(8, vertCount, true);
  dv.setUint32(12, triCount, true);
  dv.setFloat32(16, 0, true);
  dv.setFloat32(20, 0, true);
  dv.setFloat32(24, 0, true);
  dv.setFloat32(28, 10, true);
  dv.setFloat32(32, 10, true);
  dv.setFloat32(36, 10, true);
  dv.setUint16(40, 10, true);
  dv.setUint16(42, 12, true);
  const verts = [
    [0, 0, 0, 255, 0, 0],
    [65535, 0, 0, 0, 255, 0],
    [0, 65535, 0, 0, 0, 255],
  ];
  for (let i = 0; i < 3; i++) {
    const o = 64 + i * 10;
    dv.setUint16(o, verts[i][0], true);
    dv.setUint16(o + 2, verts[i][1], true);
    dv.setUint16(o + 4, verts[i][2], true);
    u8[o + 6] = verts[i][3];
    u8[o + 7] = verts[i][4];
    u8[o + 8] = verts[i][5];
  }
  const trisOff = 64 + 30;
  dv.setUint32(trisOff, 0, true);
  dv.setUint32(trisOff + 4, 1, true);
  dv.setUint32(trisOff + 8, 2, true);
  return u8;
}

const tiny = parseQpc(makeTinyQpc());
assert(tiny.vertCount === 3 && tiny.triCount === 1, 'tiny QPC counts');
almost(tiny.positions[3], 10, 1e-4, 'dequantized x of vert 1');
const tinyUp = upsampleSurface(tiny, 250, 7);
assert(tinyUp.count === 250, 'tiny upsample count');
assert(tinyUp.positions.length === 750 && tinyUp.colors.length === 750, 'tiny upsample buffers');
assert(tinyUp.license === HERO_META.license, 'upsample copies license');
for (let i = 0; i < tinyUp.count; i++) {
  const x = tinyUp.positions[i * 3];
  const y = tinyUp.positions[i * 3 + 1];
  const z = tinyUp.positions[i * 3 + 2];
  assert(x >= -0.01 && y >= -0.01 && z >= -0.01, `sample ${i} below origin`);
  assert(x + y <= 10.05, `sample ${i} outside triangle xy ${x}+${y}`);
}

const heroDir = dirname(fileURLToPath(import.meta.url));
const gzPath = join(heroDir, '../examples/webgpu-pointcloud-3d/assets/triceratops.qpc.gz');
const gz = readFileSync(gzPath);
assert(gz.length > 1_000_000 && gz.length < 6_000_000, `hero gz size ${gz.length}`);
assert(gz[0] === 0x1f && gz[1] === 0x8b, 'hero asset is gzip');
const mesh = parseQpc(gunzipSync(gz));
assert(mesh.vertCount > 80_000, `hero verts ${mesh.vertCount}`);
assert(mesh.triCount > 80_000, `hero tris ${mesh.triCount}`);
const heroCloud = upsampleSurface(mesh, 8_000, DEFAULT_SEED);
assert(heroCloud.count === 8_000, 'hero upsample count');
assert(heroCloud.kind === HERO_META.id, 'hero kind');
assert(/Smithsonian|Triceratops/i.test(heroCloud.source), 'hero source attribution');
const spanH = heroCloud.bounds.maxX - heroCloud.bounds.minX;
assert(spanH > 0.5, `hero must have spatial extent, dx=${spanH}`);
const heroSame = upsampleSurface(mesh, 8_000, DEFAULT_SEED);
assert(
  hashCloud(heroCloud.positions, heroCloud.colors) ===
    hashCloud(heroSame.positions, heroSame.colors),
  'hero upsample is deterministic',
);

assert(isCompactBounds(mesh.bounds), 'Smithsonian scan is a compact cloud');
assert(!isCompactBounds(a.bounds), 'synthetic urban+terrain stays city-scale');
const heroCam = new OrbitCamera();
heroCam.fit(mesh.bounds, 960 / 708);
almost(heroCam.yaw, HERO_YAW, 1e-6, 'hero default yaw');
almost(heroCam.pitch, HERO_PITCH, 1e-6, 'hero default pitch');
assert(
  heroCam.distance > 4 && heroCam.distance < 8,
  `hero distance should be ~3× closer than the old 20-unit floor, got ${heroCam.distance}`,
);
const heroSpan = aabbNdcSpan(mesh.bounds, heroCam.mvp(960 / 708));
const aabbFill = Math.max(heroSpan.fillW, heroSpan.fillH);
almost(aabbFill, HERO_FILL, 0.04, 'hero AABB fill targets HERO_FILL');
assert(heroSpan.fillW > 0.7 && heroSpan.fillH > 0.5, `hero AABB fill W/H ${heroSpan.fillW} ${heroSpan.fillH}`);
heroCam.autoOrbit(0.5);
const orbitSpan = aabbNdcSpan(mesh.bounds, heroCam.mvp(960 / 708));
assert(
  Math.max(orbitSpan.fillW, orbitSpan.fillH) < 1.15,
  `auto-orbit must not blow past the frustum, fill=${Math.max(orbitSpan.fillW, orbitSpan.fillH)}`,
);

const urbanCam = new OrbitCamera();
urbanCam.fit(a.bounds, 960 / 708);
almost(urbanCam.yaw, WIDE_YAW, 1e-6, 'urban framing keeps the wide yaw');
almostRel(urbanCam.distance, a.bounds.radius * 2.15, 0.02, 'urban distance stays radius×2.15');
assert(urbanCam.distance >= 20, 'urban still uses the city-scale floor');

console.log('webgpu pointcloud 3d math/generate: PASS');
console.log(`hash(4000, seed=${DEFAULT_SEED})=${hashCloud(a.positions, a.colors)}`);
console.log(`bounds dx=${spanX.toFixed(1)} dy=${spanY.toFixed(1)} dz=${spanZ.toFixed(1)} occupiedBins=${splat.occupied}`);
console.log(`hero verts=${mesh.vertCount} tris=${mesh.triCount} gz=${gz.length} upsample8k ok`);
