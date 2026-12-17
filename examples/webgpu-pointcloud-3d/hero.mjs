/**
 * CC0 Smithsonian Triceratops hero scan: load quantized mesh, upsample
 * by area-weighted triangle sampling so 500K–20M points all project as
 * real surface samples of the same specimen.
 *
 * QPC1 layout (little-endian):
 *   0  magic "QPC1"
 *   4  u16 version (=1)
 *   8  u32 vertCount, 12 u32 triCount
 *   16 f32 origin xyz, 28 f32 scale xyz
 *   40 u16 vertStride (=10), 42 u16 triStride (=12)
 *   64 verts: u16 xyz + rgb + pad
 *   then tris: u32 i0 i1 i2
 */

import { computeBounds } from './math.mjs';
import { mulberry32 } from './generate.mjs';

export const HERO_META = Object.freeze({
  id: 'smithsonian-triceratops',
  title: 'Triceratops horridus Marsh, 1889',
  credit: 'Smithsonian Institution, NMNH Paleobiology (USNM PAL500000)',
  license: 'CC0 1.0 / public domain (Smithsonian Open Access)',
  sourceUrl:
    'https://3d.si.edu/object/3d/triceratops-horridus-marsh-1889:d8c623be-4ebc-11ea-b77f-2e728ce88125',
  asset: 'assets/triceratops.qpc.gz',
  derivedNote:
    'Quantized vertices + sampled albedo + triangle indices derived from the Smithsonian low-resolution CC0 GLB.',
});

export const HERO_ASSET_URL = new URL(
  './assets/triceratops.qpc.gz',
  import.meta.url,
);

const HEADER = 64;
const VERT_STRIDE = 10;
const TRI_STRIDE = 12;

function readAscii4(u8, offset) {
  return String.fromCharCode(u8[offset], u8[offset + 1], u8[offset + 2], u8[offset + 3]);
}

/** Parse an uncompressed QPC1 buffer (header + verts + tris). */
export function parseQpc(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength < HEADER + VERT_STRIDE) {
    throw new Error('QPC too small');
  }
  if (readAscii4(u8, 0) !== 'QPC1') {
    throw new Error(`bad QPC magic: ${readAscii4(u8, 0)}`);
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const version = dv.getUint16(4, true);
  if (version !== 1) throw new Error(`unsupported QPC version ${version}`);
  const vertCount = dv.getUint32(8, true);
  const triCount = dv.getUint32(12, true);
  const ox = dv.getFloat32(16, true);
  const oy = dv.getFloat32(20, true);
  const oz = dv.getFloat32(24, true);
  const sx = dv.getFloat32(28, true);
  const sy = dv.getFloat32(32, true);
  const sz = dv.getFloat32(36, true);
  const vStride = dv.getUint16(40, true) || VERT_STRIDE;
  const tStride = dv.getUint16(42, true) || TRI_STRIDE;
  const vertsOff = HEADER;
  const trisOff = vertsOff + vertCount * vStride;
  const need = trisOff + triCount * tStride;
  if (u8.byteLength < need) {
    throw new Error(`QPC truncated: have ${u8.byteLength} need ${need}`);
  }
  const positions = new Float32Array(vertCount * 3);
  const colors = new Uint8Array(vertCount * 3);
  for (let i = 0; i < vertCount; i++) {
    const o = vertsOff + i * vStride;
    const qx = dv.getUint16(o, true) / 65535;
    const qy = dv.getUint16(o + 2, true) / 65535;
    const qz = dv.getUint16(o + 4, true) / 65535;
    positions[i * 3] = ox + qx * sx;
    positions[i * 3 + 1] = oy + qy * sy;
    positions[i * 3 + 2] = oz + qz * sz;
    colors[i * 3] = u8[o + 6];
    colors[i * 3 + 1] = u8[o + 7];
    colors[i * 3 + 2] = u8[o + 8];
  }
  const indices = new Uint32Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const o = trisOff + t * tStride;
    indices[t * 3] = dv.getUint32(o, true);
    indices[t * 3 + 1] = dv.getUint32(o + 4, true);
    indices[t * 3 + 2] = dv.getUint32(o + 8, true);
  }
  return {
    vertCount,
    triCount,
    positions,
    colors,
    indices,
    origin: [ox, oy, oz],
    scale: [sx, sy, sz],
    bounds: computeBounds(positions),
  };
}

function triangleArea(pos, i0, i1, i2) {
  const ax = pos[i1 * 3] - pos[i0 * 3];
  const ay = pos[i1 * 3 + 1] - pos[i0 * 3 + 1];
  const az = pos[i1 * 3 + 2] - pos[i0 * 3 + 2];
  const bx = pos[i2 * 3] - pos[i0 * 3];
  const by = pos[i2 * 3 + 1] - pos[i0 * 3 + 1];
  const bz = pos[i2 * 3 + 2] - pos[i0 * 3 + 2];
  const cx = ay * bz - az * by;
  const cy = az * bx - ax * bz;
  const cz = ax * by - ay * bx;
  return 0.5 * Math.hypot(cx, cy, cz);
}

function buildAreaCdf(mesh) {
  const { positions, indices, triCount } = mesh;
  const cdf = new Float64Array(triCount);
  let acc = 0;
  for (let t = 0; t < triCount; t++) {
    acc += triangleArea(
      positions,
      indices[t * 3],
      indices[t * 3 + 1],
      indices[t * 3 + 2],
    );
    cdf[t] = acc;
  }
  return { cdf, total: acc };
}

function findTri(cdf, needle) {
  let lo = 0;
  let hi = cdf.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cdf[mid] < needle) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sampleTriangle(mesh, t, u, v, outP, outC, dst) {
  let uu = u;
  let vv = v;
  if (uu + vv > 1) {
    uu = 1 - uu;
    vv = 1 - vv;
  }
  const w = 1 - uu - vv;
  const i0 = mesh.indices[t * 3];
  const i1 = mesh.indices[t * 3 + 1];
  const i2 = mesh.indices[t * 3 + 2];
  const p = mesh.positions;
  const c = mesh.colors;
  outP[dst * 3] = w * p[i0 * 3] + uu * p[i1 * 3] + vv * p[i2 * 3];
  outP[dst * 3 + 1] = w * p[i0 * 3 + 1] + uu * p[i1 * 3 + 1] + vv * p[i2 * 3 + 1];
  outP[dst * 3 + 2] = w * p[i0 * 3 + 2] + uu * p[i1 * 3 + 2] + vv * p[i2 * 3 + 2];
  outC[dst * 3] = Math.round(w * c[i0 * 3] + uu * c[i1 * 3] + vv * c[i2 * 3]);
  outC[dst * 3 + 1] = Math.round(
    w * c[i0 * 3 + 1] + uu * c[i1 * 3 + 1] + vv * c[i2 * 3 + 1],
  );
  outC[dst * 3 + 2] = Math.round(
    w * c[i0 * 3 + 2] + uu * c[i1 * 3 + 2] + vv * c[i2 * 3 + 2],
  );
}

/**
 * Deterministic surface sampling of the hero mesh. Every output point lies
 * on a triangle of the Smithsonian scan (barycentric jitter), so 20M points
 * are genuine projected samples — not a duplicated sprite.
 */
export function upsampleSurface(mesh, count, seed = 1) {
  const n = Math.max(1, count | 0);
  const positions = new Float32Array(n * 3);
  const colors = new Uint8Array(n * 3);
  const srcN = mesh.vertCount;
  const takeVerts = Math.min(n, srcN);
  const step = srcN / takeVerts;
  for (let i = 0; i < takeVerts; i++) {
    const s = Math.min(srcN - 1, (i * step) | 0);
    positions[i * 3] = mesh.positions[s * 3];
    positions[i * 3 + 1] = mesh.positions[s * 3 + 1];
    positions[i * 3 + 2] = mesh.positions[s * 3 + 2];
    colors[i * 3] = mesh.colors[s * 3];
    colors[i * 3 + 1] = mesh.colors[s * 3 + 1];
    colors[i * 3 + 2] = mesh.colors[s * 3 + 2];
  }
  if (n > takeVerts) {
    const { cdf, total } = buildAreaCdf(mesh);
    const rng = mulberry32(seed >>> 0);
    const span = total > 0 ? total : 1;
    for (let i = takeVerts; i < n; i++) {
      const t = findTri(cdf, rng() * span);
      sampleTriangle(mesh, t, rng(), rng(), positions, colors, i);
    }
  }
  return {
    positions,
    colors,
    count: n,
    bounds: computeBounds(positions),
    seed,
    kind: HERO_META.id,
    source: `${HERO_META.title} · ${HERO_META.credit}`,
    license: HERO_META.license,
    sourceUrl: HERO_META.sourceUrl,
  };
}

async function gunzipBytes(u8) {
  if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
    if (typeof DecompressionStream === 'function') {
      const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    throw new Error('gzip hero asset needs DecompressionStream');
  }
  return u8;
}

let cachedMesh = null;

export function setHeroMeshForTests(mesh) {
  cachedMesh = mesh;
}

export async function loadHeroMesh(url = HERO_ASSET_URL) {
  if (cachedMesh) return cachedMesh;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`hero asset HTTP ${res.status} (${url})`);
  const gz = new Uint8Array(await res.arrayBuffer());
  const raw = await gunzipBytes(gz);
  cachedMesh = parseQpc(raw);
  return cachedMesh;
}

export async function loadHeroCloud(count, seed = 20261217) {
  const mesh = await loadHeroMesh();
  return upsampleSurface(mesh, count, seed);
}
