/**
 * Deterministic synthetic 3D scene: hilly terrain + river + urban blocks.
 * Not a uniform noise cube — elevation, occlusion, and colour vary in 3D.
 */

import { computeBounds } from './math.mjs';

export const PRESET_COUNTS = Object.freeze([
  500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000, 20_000_000,
]);
export const DEFAULT_SEED = 20261217;
export const DEFAULT_COUNT = 1_000_000;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(ix, iy) {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263);
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function fade(t) {
  return t * t * (3 - 2 * t);
}

function valueNoise(x, y) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fade(fx);
  const sy = fade(fy);
  const a = hash2(x0, y0);
  const b = hash2(x0 + 1, y0);
  const c = hash2(x0, y0 + 1);
  const d = hash2(x0 + 1, y0 + 1);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function fbm(x, y) {
  let v = 0;
  let a = 1;
  let f = 1;
  let s = 0;
  for (let i = 0; i < 5; i++) {
    v += a * valueNoise(x * f, y * f);
    s += a;
    a *= 0.5;
    f *= 2.03;
  }
  return v / s;
}

function riverFactor(x, y) {
  const cx = (x + y) * 0.5;
  const meander = Math.sin(cx * 0.035) * 18 + Math.sin(cx * 0.09) * 6;
  const dist = Math.abs(x - y - meander);
  if (dist > 22) return 0;
  return 1 - dist / 22;
}

export function terrainHeight(x, y) {
  const n = fbm(x * 0.0075, y * 0.0075);
  const ridge = Math.abs(fbm(x * 0.0035 + 40, y * 0.0035 - 12) - 0.5) * 2;
  let h = 4 + n * 22 + ridge * 16;
  const hill = Math.exp(-((x + 80) * (x + 80) + (y - 90) * (y - 90)) / 14000);
  h += hill * 18;
  const rf = riverFactor(x, y);
  if (rf > 0) h -= rf * rf * 14;
  return h;
}

function inCity(x, y) {
  return x > 10 && x < 210 && y > -10 && y < 200;
}

function layoutBuildings() {
  const buildings = [];
  const originX = 28;
  const originY = 18;
  const cols = 8;
  const rows = 7;
  const block = 18;
  const street = 8;
  for (let iy = 0; iy < rows; iy++) {
      for (let ix = 0; ix < cols; ix++) {
      const occupied = hash2(ix + 31, iy + 91) > 0.16;
      if (!occupied) continue;
      const x0 = originX + ix * (block + street) + 1.2;
      const y0 = originY + iy * (block + street) + 1.2;
      const w = block - 2.4 - hash2(ix, iy) * 3;
      const d = block - 2.4 - hash2(iy, ix) * 3;
      const x1 = x0 + w;
      const y1 = y0 + d;
      const cx = (x0 + x1) * 0.5;
      const cy = (y0 + y1) * 0.5;
      const ground = terrainHeight(cx, cy);
      const downtown = ix >= 2 && ix <= 5 && iy >= 2 && iy <= 5;
      const floors = downtown
        ? 8 + Math.floor(hash2(ix + 7, iy + 3) * 16)
        : 2 + Math.floor(hash2(ix + 2, iy + 9) * 8);
      const z0 = ground + 0.4;
      const z1 = z0 + floors * 3.4;
      buildings.push({ x0, y0, x1, y1, z0, z1, downtown });
    }
  }
  buildings.push({
    x0: 96, y0: 88, x1: 108, y1: 100, z0: terrainHeight(102, 94) + 0.4,
    z1: terrainHeight(102, 94) + 72, downtown: true, landmark: true,
  });
  buildings.push({
    x0: 118, y0: 104, x1: 128, y1: 118, z0: terrainHeight(123, 111) + 0.4,
    z1: terrainHeight(123, 111) + 58, downtown: true, landmark: true,
  });
  return buildings;
}

function hitBuilding(buildings, x, y) {
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i];
    if (x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1) return b;
  }
  return null;
}

function setPoint(positions, colors, i, x, y, z, r, g, b) {
  const o = i * 3;
  positions[o] = x;
  positions[o + 1] = y;
  positions[o + 2] = z;
  colors[o] = r;
  colors[o + 1] = g;
  colors[o + 2] = b;
}

function terrainColor(x, y, z, rf) {
  if (rf > 0.35) {
    const u = Math.min(1, rf);
    return [20 + u * 10, 90 + u * 40, 130 + u * 50];
  }
  const t = Math.min(1, Math.max(0, (z - 2) / 40));
  if (t < 0.25) return [34, 110, 48];
  if (t < 0.55) return [90 + t * 40, 140, 50];
  if (t < 0.8) return [150, 130 - t * 20, 70];
  return [200, 200, 210];
}

function buildingColor(b, x, y, z, face) {
  if (face === 4) {
    return b.landmark ? [196, 168, 92] : [168, 166, 160];
  }
  const u = Math.floor((x + y) * 2);
  const v = Math.floor((z - b.z0) / 3.2);
  const window = (u + v) % 2 === 0 && z > b.z0 + 1.6 && z < b.z1 - 1.2;
  if (window) {
    const lit = hash2(u + 4, v + 11) > 0.45;
    return lit ? [210, 190, 90] : [40, 70, 110];
  }
  const concrete = b.downtown ? 150 : 128;
  return [concrete, concrete - 4, concrete - 10];
}

/**
 * @returns {{
 *   positions: Float32Array,
 *   colors: Uint8Array,
 *   count: number,
 *   bounds: object,
 *   seed: number,
 *   kind: string,
 * }}
 */
export function generateUrbanTerrainCloud(count, seed = DEFAULT_SEED) {
  const n = Math.max(1, count | 0);
  const positions = new Float32Array(n * 3);
  const colors = new Uint8Array(n * 3);
  const rng = mulberry32(seed);
  const buildings = layoutBuildings();

  const nTerrain = Math.floor(n * 0.52);
  const nBuildings = Math.floor(n * 0.34);
  const nTrees = Math.floor(n * 0.08);

  const world = 360;
  const half = world * 0.5;

  let i = 0;
  while (i < nTerrain) {
    const x = rng() * world - half;
    const y = rng() * world - half;
    if (hitBuilding(buildings, x, y)) continue;
    const rf = riverFactor(x, y);
    const z = terrainHeight(x, y) + rng() * 0.35;
    const [r, g, b] = terrainColor(x, y, z, rf);
    setPoint(positions, colors, i, x, y, z, r, g, b);
    i++;
  }

  const terrainEnd = i;
  const bldgEnd = terrainEnd + nBuildings;
  while (i < bldgEnd) {
    const b = buildings[(rng() * buildings.length) | 0];
    const face = (rng() * 5) | 0;
    let x;
    let y;
    let z;
    if (face === 4) {
      x = b.x0 + rng() * (b.x1 - b.x0);
      y = b.y0 + rng() * (b.y1 - b.y0);
      z = b.z1 + rng() * 0.25;
    } else {
      z = b.z0 + rng() * (b.z1 - b.z0);
      const t = rng();
      if (face === 0) {
        x = b.x0;
        y = b.y0 + t * (b.y1 - b.y0);
      } else if (face === 1) {
        x = b.x1;
        y = b.y0 + t * (b.y1 - b.y0);
      } else if (face === 2) {
        y = b.y0;
        x = b.x0 + t * (b.x1 - b.x0);
      } else {
        y = b.y1;
        x = b.x0 + t * (b.x1 - b.x0);
      }
    }
    const [r, g, bcol] = buildingColor(b, x, y, z, face);
    setPoint(positions, colors, i, x, y, z, r, g, bcol);
    i++;
  }

  const treeEnd = bldgEnd + nTrees;
  while (i < treeEnd) {
    const x = rng() * world - half;
    const y = rng() * world - half;
    if (inCity(x, y) && rng() < 0.7) continue;
    if (hitBuilding(buildings, x, y)) continue;
    if (riverFactor(x, y) > 0.4) continue;
    const ground = terrainHeight(x, y);
    const trunk = rng() < 0.22;
    if (trunk) {
      setPoint(
        positions, colors, i,
        x + (rng() - 0.5) * 0.4,
        y + (rng() - 0.5) * 0.4,
        ground + rng() * 4.5,
        90, 60, 30,
      );
    } else {
      const h = 4.5 + rng() * 5;
      const rad = 1.6 + rng() * 1.8;
      const a = rng() * Math.PI * 2;
      const rr = rng() * rad;
      setPoint(
        positions, colors, i,
        x + Math.cos(a) * rr,
        y + Math.sin(a) * rr,
        ground + h + (rng() - 0.5) * 1.6,
        30 + (rng() * 40) | 0,
        110 + (rng() * 70) | 0,
        36 + (rng() * 30) | 0,
      );
    }
    i++;
  }

  let guard = 0;
  while (i < n && guard < n * 8) {
    guard++;
    const ix = (rng() * 8) | 0;
    const iy = (rng() * 7) | 0;
    const alongStreet = rng() < 0.5;
    let x;
    let y;
    if (alongStreet) {
      x = 28 + ix * 26 + 18 + rng() * 8;
      y = 18 + rng() * (7 * 26);
    } else {
      x = 28 + rng() * (8 * 26);
      y = 18 + iy * 26 + 18 + rng() * 8;
    }
    if (x < -half || y < -half || x > half || y > half) continue;
    if (hitBuilding(buildings, x, y)) continue;
    const z = terrainHeight(x, y) + 0.15 + rng() * 0.1;
    const lane = ((x * 3 + y) | 0) % 17 === 0;
    setPoint(
      positions, colors, i, x, y, z,
      lane ? 210 : 42,
      lane ? 200 : 44,
      lane ? 80 : 48,
    );
    i++;
  }
  while (i < n) {
    const x = rng() * world - half;
    const y = rng() * world - half;
    const z = terrainHeight(x, y);
    const [r, g, b] = terrainColor(x, y, z, riverFactor(x, y));
    setPoint(positions, colors, i, x, y, z, r, g, b);
    i++;
  }

  const bounds = computeBounds(positions);
  return {
    positions,
    colors,
    count: n,
    bounds,
    seed,
    kind: 'synthetic-urban-terrain',
    buildings: buildings.length,
  };
}

export function hashCloud(positions, colors) {
  const n = (positions.length / 3) | 0;
  let h = 2166136261 >>> 0;
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  const mix = (u) => {
    h ^= u >>> 0;
    h = Math.imul(h, 16777619);
  };
  const mixF = (v) => {
    f32[0] = v;
    mix(u32[0]);
  };
  const samples = [0, 1, n >> 3, n >> 2, n >> 1, (n * 3) >> 2, n - 2, n - 1];
  for (const i of samples) {
    if (i < 0 || i >= n) continue;
    mixF(positions[i * 3]);
    mixF(positions[i * 3 + 1]);
    mixF(positions[i * 3 + 2]);
    mix(colors[i * 3]);
    mix(colors[i * 3 + 1]);
    mix(colors[i * 3 + 2]);
  }
  mix(n);
  return h >>> 0;
}

export function elevationColors(positions) {
  const n = (positions.length / 3) | 0;
  const colors = new Uint8Array(n * 3);
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const z = positions[i * 3 + 2];
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const span = Math.max(1e-5, maxZ - minZ);
  for (let i = 0; i < n; i++) {
    const t = (positions[i * 3 + 2] - minZ) / span;
    let r;
    let g;
    let b;
    if (t < 0.18) {
      const u = t / 0.18;
      r = 18 + u * 20;
      g = 70 + u * 90;
      b = 120 + u * 40;
    } else if (t < 0.42) {
      const u = (t - 0.18) / 0.24;
      r = 38 + u * 70;
      g = 130 + u * 70;
      b = 55 - u * 20;
    } else if (t < 0.68) {
      const u = (t - 0.42) / 0.26;
      r = 160 + u * 50;
      g = 150 - u * 40;
      b = 70 - u * 20;
    } else {
      r = 200;
      g = 200;
      b = 210;
    }
    colors[i * 3] = r;
    colors[i * 3 + 1] = g;
    colors[i * 3 + 2] = b;
  }
  return colors;
}
