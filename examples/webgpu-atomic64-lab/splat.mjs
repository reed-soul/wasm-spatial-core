/**
 * Disposable WebGPU atomic-vec2u-min-max compute-splat lab.
 *
 * Official packing (Chrome Developers, 2026-12-15; verified 2026-12-16):
 *   https://developer.chrome.com/blog/new-in-webgpu-157-160
 *
 *   atomic<vec2u> is a 64-bit unsigned integer.
 *   component 0 = least significant 32 bits  = payload (point id)
 *   component 1 = most significant 32 bits   = sort key (depth)
 *   Only atomicStoreMin / atomicStoreMax. No return value. No atomicLoad.
 *   storage + read_write only; not workgroup.
 *
 * Closest-fragment rule with atomicStoreMin:
 *   nearer depth is a *smaller* unsigned high word, so it wins.
 *   Depth ties: the smaller point id wins (low 32 bits compared next).
 *
 * Availability is runtime feature detection — never a Chrome version number.
 * This module is Node-importable: GPU helpers no-op unless navigator.gpu exists.
 */

export const FEATURE_NAME = 'atomic-vec2u-min-max';
export const WGSL_ENABLE = 'atomic_vec2u_min_max';

/** Empty bin: max u64 so any real packed value wins under min. */
export const EMPTY_LO = 0xffffffff;
export const EMPTY_HI = 0xffffffff;
export const EMPTY_PACKED = 0xffffffffffffffffn;

/** Depth 0xFFFFFFFF is reserved as the empty high word. */
export const MAX_DEPTH = 0xfffffffe;

export const WORKGROUP_SIZE = 64;

export const TIE_RULE =
  'atomicStoreMin compares the whole 64-bit unsigned value. High 32 bits = depth, low 32 bits = point id. Smaller packed value wins: nearer (smaller) depth first; if depths are equal, the smaller point id wins.';

export function packU64(id, depth) {
  return (BigInt(depth >>> 0) << 32n) | BigInt(id >>> 0);
}

export function unpackU64(packed) {
  return {
    id: Number(packed & 0xffffffffn),
    depth: Number(packed >> 32n),
  };
}

export function isEmptyPacked(packed) {
  return packed === EMPTY_PACKED;
}

export function clampDepth(depth) {
  const d = depth >>> 0;
  return d > MAX_DEPTH ? MAX_DEPTH : d;
}

/**
 * Known overlap + tie cases. Pixel (0,0): depths 10/20/10, ids 5/1/7 → winner id 5.
 * Pixel (2,0): equal depth 50, ids 9 then 2 → winner id 2.
 */
export function makeOverlapFixture() {
  return [
    { x: 0, y: 0, depth: 10, id: 5 },
    { x: 0, y: 0, depth: 20, id: 1 },
    { x: 0, y: 0, depth: 10, id: 7 },
    { x: 1, y: 0, depth: 3, id: 100 },
    { x: 2, y: 0, depth: 50, id: 9 },
    { x: 2, y: 0, depth: 50, id: 2 },
    { x: 3, y: 0, depth: 800, id: 3 },
    { x: 3, y: 0, depth: 12, id: 4 },
  ];
}

export function expectedFixtureWinners() {
  return [
    { x: 0, y: 0, id: 5, depth: 10 },
    { x: 1, y: 0, id: 100, depth: 3 },
    { x: 2, y: 0, id: 2, depth: 50 },
    { x: 3, y: 0, id: 4, depth: 12 },
  ];
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthetic screen-space points. 75% land in an 8×8 dense patch so overdraw
 * is real. Fixture points are always prepended. Bulk ids start at 10_000
 * so they cannot collide with fixture ids.
 */
export function generateSyntheticPoints(n, width, height, seed = 1) {
  const fixture = makeOverlapFixture();
  const count = Math.max(n, fixture.length);
  const points = fixture.slice();
  const rng = mulberry32(seed);
  const denseW = Math.min(8, width);
  const denseH = Math.min(8, height);
  for (let i = fixture.length; i < count; i++) {
    const dense = rng() < 0.75;
    const x = dense ? (rng() * denseW) | 0 : (rng() * width) | 0;
    const y = dense ? (rng() * denseH) | 0 : (rng() * height) | 0;
    const depth = (rng() * 0x00fffffe) | 0;
    points.push({ x, y, depth, id: 10_000 + i });
  }
  return points;
}

export function pointsToGpuBuffer(points) {
  const buf = new Uint32Array(points.length * 4);
  for (let i = 0; i < points.length; i++) {
    const o = i * 4;
    const p = points[i];
    buf[o] = p.x >>> 0;
    buf[o + 1] = p.y >>> 0;
    buf[o + 2] = clampDepth(p.depth);
    buf[o + 3] = p.id >>> 0;
  }
  return buf;
}

export function emptyClosestU32(binCount) {
  const u = new Uint32Array(binCount * 2);
  u.fill(0xffffffff);
  return u;
}

export function binsToLoHi(bins) {
  const out = new Uint32Array(bins.length * 2);
  for (let i = 0; i < bins.length; i++) {
    const { id, depth } = unpackU64(bins[i]);
    out[i * 2] = id;
    out[i * 2 + 1] = depth;
  }
  return out;
}

/**
 * CPU reference: per-bin unsigned 64-bit min of packed (depth<<32 | id).
 */
export function cpuSplat(points, width, height) {
  const bins = new BigUint64Array(width * height);
  bins.fill(EMPTY_PACKED);
  let writes = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const x = p.x >>> 0;
    const y = p.y >>> 0;
    if (x >= width || y >= height) continue;
    const packed = packU64(p.id, clampDepth(p.depth));
    const idx = y * width + x;
    if (packed < bins[idx]) bins[idx] = packed;
    writes++;
  }
  let occupied = 0;
  let overdrawWrites = 0;
  const hits = new Uint32Array(width * height);
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const x = p.x >>> 0;
    const y = p.y >>> 0;
    if (x >= width || y >= height) continue;
    hits[y * width + x]++;
  }
  for (let i = 0; i < hits.length; i++) {
    if (hits[i] > 0) occupied++;
    if (hits[i] > 1) overdrawWrites += hits[i] - 1;
  }
  return { bins, writes, occupied, overdrawWrites, hits };
}

export function fixtureWinnersMatch(bins, width) {
  const expected = expectedFixtureWinners();
  const mismatches = [];
  for (const exp of expected) {
    const packed = bins[exp.y * width + exp.x];
    const got = unpackU64(packed);
    if (got.id !== exp.id || got.depth !== exp.depth) {
      mismatches.push({ expected: exp, got });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * Compare CPU BigUint64 bins to GPU interleaved [lo, hi, lo, hi, …] u32s.
 * Correctness is winner-id (and depth) on occupied bins only.
 */
export function compareBins(cpuBins, gpuLoHi, width, height) {
  const n = width * height;
  let match = 0;
  let mismatch = 0;
  let emptyBoth = 0;
  const mismatches = [];
  for (let i = 0; i < n; i++) {
    const cpuEmpty = cpuBins[i] === EMPTY_PACKED;
    const gpuId = gpuLoHi[i * 2] >>> 0;
    const gpuDepth = gpuLoHi[i * 2 + 1] >>> 0;
    const gpuEmpty = gpuId === EMPTY_LO && gpuDepth === EMPTY_HI;
    if (cpuEmpty && gpuEmpty) {
      emptyBoth++;
      continue;
    }
    const cpu = unpackU64(cpuBins[i]);
    if (cpu.id === gpuId && cpu.depth === gpuDepth) {
      match++;
    } else {
      mismatch++;
      if (mismatches.length < 16) {
        mismatches.push({
          i,
          x: i % width,
          y: (i / width) | 0,
          cpu,
          gpu: { id: gpuId, depth: gpuDepth },
        });
      }
    }
  }
  const occupied = match + mismatch;
  return {
    match,
    mismatch,
    emptyBoth,
    occupied,
    mismatches,
    ok: mismatch === 0,
    correctness: occupied === 0 ? 1 : match / occupied,
  };
}

export function parseChromeVersion(ua) {
  if (!ua) return null;
  const m = /(?:Chrome|Chromium|Edg)\/(\d+(?:\.\d+)*)/.exec(ua);
  return m ? m[1] : null;
}

export function collectHostInfo() {
  const isBrowser = typeof navigator !== 'undefined';
  const ua = isBrowser ? navigator.userAgent : `node ${process.version}`;
  return {
    recordedAt: new Date().toISOString(),
    userAgent: ua,
    platform: isBrowser ? navigator.platform : process.platform,
    language: isBrowser ? navigator.language : undefined,
    hardwareConcurrency: isBrowser
      ? navigator.hardwareConcurrency
      : undefined,
    deviceMemoryGiB: isBrowser ? navigator.deviceMemory : undefined,
    chromeVersion: parseChromeVersion(ua),
  };
}

/**
 * Runtime detection. Does not treat Chrome ≥ 157 as sufficient.
 */
export async function detectAtomic64() {
  const result = {
    hasNavigatorGpu: typeof navigator !== 'undefined' && !!navigator.gpu,
    adapter: false,
    feature: false,
    adapterInfo: null,
    features: [],
    reason: null,
  };
  if (!result.hasNavigatorGpu) {
    result.reason = 'navigator.gpu is missing';
    return result;
  }
  let adapter;
  try {
    adapter = await navigator.gpu.requestAdapter({
      powerPreference: 'high-performance',
    });
  } catch (e) {
    result.reason = `requestAdapter failed: ${e && e.message ? e.message : e}`;
    return result;
  }
  if (!adapter) {
    result.reason = 'requestAdapter() returned null';
    return result;
  }
  result.adapter = true;
  result.features = [...adapter.features].sort();
  result.feature = adapter.features.has(FEATURE_NAME);
  try {
    const info = adapter.info;
    result.adapterInfo = {
      vendor: info?.vendor ?? '',
      architecture: info?.architecture ?? '',
      device: info?.device ?? '',
      description: info?.description ?? '',
      backend: info?.backend ?? '',
      isFallbackAdapter: adapter.isFallbackAdapter === true,
    };
  } catch {
    result.adapterInfo = {
      isFallbackAdapter: adapter.isFallbackAdapter === true,
    };
  }
  if (!result.feature) {
    result.reason = `adapter.features.has("${FEATURE_NAME}") is false`;
  }
  result.adapterHandle = adapter;
  return result;
}

export const SPLAT_WGSL = `enable atomic_vec2u_min_max;

struct Params {
  width: u32,
  height: u32,
  point_count: u32,
  _pad: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> points: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> closest: array<atomic<vec2u>>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.point_count) { return; }
  let p = points[i];
  let x = p.x;
  let y = p.y;
  if (x >= params.width || y >= params.height) { return; }
  let idx = y * params.width + x;
  // component 0 (low) = point id, component 1 (high) = depth
  atomicStoreMin(&closest[idx], vec2u(p.w, p.z));
}
`;

/**
 * Dispatch one compute splat and read the closest buffer back.
 * Caller must have requested the feature on this adapter.
 */
export async function gpuSplat(adapter, points, width, height) {
  const device = await adapter.requestDevice({
    requiredFeatures: [FEATURE_NAME],
    label: 'webgpu-atomic64-lab',
  });

  const lost = [];
  device.lost.then((info) => {
    lost.push(`${info.reason}: ${info.message}`);
  });

  try {
    const module = device.createShaderModule({
      label: 'atomic64-splat',
      code: SPLAT_WGSL,
    });
    if (typeof module.getCompilationInfo === 'function') {
      const info = await module.getCompilationInfo();
      const errors = info.messages.filter((m) => m.type === 'error');
      if (errors.length) {
        throw new Error(
          `WGSL compile failed: ${errors.map((e) => e.message).join('; ')}`,
        );
      }
    }

    const pipeline = device.createComputePipeline({
      label: 'atomic64-splat-pipeline',
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });

    const pointCount = points.length;
    const binCount = width * height;
    const pointBytes = pointCount * 16;
    const closestBytes = binCount * 8;

    const uniformData = new ArrayBuffer(16);
    const uniformU32 = new Uint32Array(uniformData);
    uniformU32[0] = width;
    uniformU32[1] = height;
    uniformU32[2] = pointCount;

    const uniformBuffer = device.createBuffer({
      label: 'params',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const pointBuffer = device.createBuffer({
      label: 'points',
      size: pointBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const closestBuffer = device.createBuffer({
      label: 'closest',
      size: closestBytes,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
    const readBuffer = device.createBuffer({
      label: 'readback',
      size: closestBytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    device.queue.writeBuffer(uniformBuffer, 0, uniformData);
    device.queue.writeBuffer(pointBuffer, 0, pointsToGpuBuffer(points));
    device.queue.writeBuffer(closestBuffer, 0, emptyClosestU32(binCount));

    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: pointBuffer } },
        { binding: 2, resource: { buffer: closestBuffer } },
      ],
    });

    const t0 = performance.now();
    const encoder = device.createCommandEncoder({ label: 'atomic64-splat' });
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(pointCount / WORKGROUP_SIZE));
    pass.end();
    encoder.copyBufferToBuffer(closestBuffer, 0, readBuffer, 0, closestBytes);
    device.queue.submit([encoder.finish()]);
    await readBuffer.mapAsync(GPUMapMode.READ);
    const gpuMs = performance.now() - t0;

    const gpuLoHi = new Uint32Array(readBuffer.getMappedRange().slice(0));
    readBuffer.unmap();

    for (const b of [uniformBuffer, pointBuffer, closestBuffer, readBuffer]) {
      b.destroy();
    }

    if (lost.length) {
      throw new Error(`GPU device lost during splat: ${lost.join('; ')}`);
    }

    return { gpuLoHi, gpuMs, shaderMessages: [] };
  } finally {
    device.destroy();
  }
}

export function pointsToXyz(points) {
  const xyz = new Float32Array(points.length * 3);
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    xyz[i * 3] = p.x;
    xyz[i * 3 + 1] = p.y;
    xyz[i * 3 + 2] = p.depth / 0x10000;
  }
  return xyz;
}
