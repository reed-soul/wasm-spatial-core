/**
 * 3D camera, WebGPU clip-space projection, and depth packing helpers.
 *
 * Clip convention matches WGSL / WebGPU (perspectiveZO):
 *   ndc.x, ndc.y ∈ [-1, 1],  ndc.z ∈ [0, 1]  (0 = near, 1 = far)
 * Framebuffer y = 0 is the top of the canvas.
 *
 * Packing is the official atomic<vec2u> layout from the sibling lab:
 *   high 32 bits = depth, low 32 bits = point id.
 *   atomicStoreMin → smaller packed u64 wins (nearer, then smaller id).
 */

import {
  EMPTY_PACKED,
  MAX_DEPTH,
  clampDepth,
  packU64,
  unpackU64,
} from '../webgpu-atomic64-lab/splat.mjs';

export { EMPTY_PACKED, MAX_DEPTH, clampDepth, packU64, unpackU64 };

export const FOV_Y = (50 * Math.PI) / 180;
export const Z_NEAR = 0.5;
export const Z_FAR = 5000;
export const UP = Object.freeze([0, 0, 1]);

/** WebGPU default for `device.limits.maxComputeWorkgroupsPerDimension`. */
export const DEFAULT_MAX_WORKGROUPS_PER_DIM = 65535;

/**
 * 2D compute dispatch that never exceeds `maxWorkgroupsPerDim` on X or Y.
 * Point index in WGSL: `gid.y * (num_workgroups.x * workgroupSize) + gid.x`
 * with `@workgroup_size(workgroupSize)` (Y/Z size 1).
 */
export function computeDispatch2D(
  pointCount,
  workgroupSize = 64,
  maxWorkgroupsPerDim = DEFAULT_MAX_WORKGROUPS_PER_DIM,
) {
  const n = Math.max(0, Math.floor(Number(pointCount)) || 0);
  const wgSize = Math.max(1, Math.floor(Number(workgroupSize)) || 1);
  const maxDim = Math.max(1, Math.floor(Number(maxWorkgroupsPerDim)) || 1);
  if (n === 0) {
    return { wgX: 1, wgY: 1, workgroupSize: wgSize, stride: wgSize };
  }
  const groupsNeeded = Math.ceil(n / wgSize);
  const wgX = Math.min(groupsNeeded, maxDim);
  let wgY = Math.ceil(groupsNeeded / wgX);
  if (wgY > maxDim) wgY = maxDim;
  return {
    wgX,
    wgY,
    workgroupSize: wgSize,
    stride: wgX * wgSize,
  };
}

export function splatPointIndex(gidX, gidY, numWorkgroupsX, workgroupSize) {
  return gidY * (numWorkgroupsX * workgroupSize) + gidX;
}

/**
 * Recover positive view-space depth (−mv.z) from WebGPU perspectiveZO ndc.z ∈ [0, 1].
 * `viewZ = (zNear * zFar) / (zFar - ndcZ * (zFar - zNear))`
 */
export function viewZFromNdcZ(ndcZ, zNear, zFar) {
  const z = ndcZ < 0 ? 0 : ndcZ > 1 ? 1 : ndcZ;
  const denom = zFar - z * (zFar - zNear);
  return (zNear * zFar) / (Math.abs(denom) < 1e-20 ? 1e-20 : denom);
}

/** Same linear depth ramp as ThreePointsRenderer: `(viewZ - near) / (far - near)`. */
export function linearDepthT(viewZ, zNear, zFar) {
  return Math.min(
    1,
    Math.max(0, (viewZ - zNear) / Math.max(zFar - zNear, 1e-5)),
  );
}

export function packedDepthToLinearT(packedHi, zNear, zFar) {
  return linearDepthT(viewZFromNdcZ(packedHi / DEPTH_SCALE, zNear, zFar), zNear, zFar);
}

/** Broken 32-bit packing: 16-bit depth (high) + 16-bit truncated id (low). */
export const DEPTH_U16_SCALE = 65534;
export const EMPTY_U32 = 0xffffffff;

export function quantizeDepth16(ndcZ) {
  const t = ndcZ < 0 ? 0 : ndcZ > 1 ? 1 : ndcZ;
  const q = Math.round(t * DEPTH_U16_SCALE);
  return q > 0xfffe ? 0xfffe : q & 0xffff;
}

export function packU32_16_16(id, depth16) {
  return (((depth16 & 0xffff) << 16) | (id & 0xffff)) >>> 0;
}

export function unpackU32_16_16(packed) {
  return { id: packed & 0xffff, depth: (packed >>> 16) & 0xffff };
}

export function mat4Identity() {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

/** WebGPU / gl-matrix perspectiveZO: clip.z in [0, 1]. Column-major. */
export function perspectiveZO(fovY, aspect, near, far) {
  const f = 1 / Math.tan(fovY / 2);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = far * nf;
  out[11] = -1;
  out[14] = far * near * nf;
  return out;
}

export function lookAt(eye, center, up = UP) {
  let zx = eye[0] - center[0];
  let zy = eye[1] - center[1];
  let zz = eye[2] - center[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  const z0 = zx / len;
  const z1 = zy / len;
  const z2 = zz / len;

  let x0 = up[1] * z2 - up[2] * z1;
  let x1 = up[2] * z0 - up[0] * z2;
  let x2 = up[0] * z1 - up[1] * z0;
  len = Math.hypot(x0, x1, x2) || 1;
  x0 /= len;
  x1 /= len;
  x2 /= len;

  const y0 = z1 * x2 - z2 * x1;
  const y1 = z2 * x0 - z0 * x2;
  const y2 = z0 * x1 - z1 * x0;

  const out = new Float32Array(16);
  out[0] = x0;
  out[1] = y0;
  out[2] = z0;
  out[4] = x1;
  out[5] = y1;
  out[6] = z1;
  out[8] = x2;
  out[9] = y2;
  out[10] = z2;
  out[12] = -(x0 * eye[0] + x1 * eye[1] + x2 * eye[2]);
  out[13] = -(y0 * eye[0] + y1 * eye[1] + y2 * eye[2]);
  out[14] = -(z0 * eye[0] + z1 * eye[1] + z2 * eye[2]);
  out[15] = 1;
  return out;
}

export function mat4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[r] * b[c * 4] +
        a[4 + r] * b[c * 4 + 1] +
        a[8 + r] * b[c * 4 + 2] +
        a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

export function transformVec4(m, x, y, z, w = 1) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w,
  ];
}

/** Exact in f32 (ulp at 2^32 is 256). Matches WGSL splat depth scale. */
export const DEPTH_SCALE = 4294967040;

export function quantizeDepth(ndcZ) {
  const t = ndcZ < 0 ? 0 : ndcZ > 1 ? 1 : ndcZ;
  const q = Math.round(t * DEPTH_SCALE);
  return q > MAX_DEPTH ? MAX_DEPTH : q >>> 0;
}

/**
 * Project a world-space point through an MVP matrix onto a width×height canvas.
 * Returns null when the point is behind the camera or outside the clip volume.
 */
export function projectPoint(mvp, x, y, z, width, height) {
  const [cx, cy, cz, cw] = transformVec4(mvp, x, y, z, 1);
  if (!(cw > 0)) return null;
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  const ndcZ = cz / cw;
  if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1 || ndcZ < 0 || ndcZ > 1) {
    return null;
  }
  const px = Math.floor((ndcX * 0.5 + 0.5) * width);
  const py = Math.floor((0.5 - ndcY * 0.5) * height);
  if (px < 0 || py < 0 || px >= width || py >= height) return null;
  const depth = quantizeDepth(ndcZ);
  return { px, py, depth, ndcX, ndcY, ndcZ, id: 0 };
}

/** CPU reference for the 3D compute splat (same packing / tie rule as the lab). */
export function cpuSplat3d(points, mvp, width, height) {
  const bins = new BigUint64Array(width * height);
  bins.fill(EMPTY_PACKED);
  let writes = 0;
  let occupied = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const hit = projectPoint(mvp, p.x, p.y, p.z, width, height);
    if (!hit) continue;
    const packed = packU64(p.id >>> 0, clampDepth(hit.depth));
    const idx = hit.py * width + hit.px;
    if (packed < bins[idx]) bins[idx] = packed;
    writes++;
  }
  for (let i = 0; i < bins.length; i++) {
    if (bins[i] !== EMPTY_PACKED) occupied++;
  }
  return { bins, writes, occupied };
}

export function computeBounds(positions) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  const n = (positions.length / 3) | 0;
  for (let i = 0; i < n; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius =
    Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5 || 1;
  return { minX, minY, minZ, maxX, maxY, maxZ, cx, cy, cz, radius };
}

export function orbitEye(target, yaw, pitch, distance) {
  const cp = Math.cos(pitch);
  return [
    target[0] + distance * cp * Math.sin(yaw),
    target[1] + distance * cp * Math.cos(yaw),
    target[2] + distance * Math.sin(pitch),
  ];
}

/** Compact scans (hero / small LAS) vs city-scale synthetic clouds. */
export const COMPACT_RADIUS = 25;

/** 3/4 hero pose (~45° yaw, ~24° elevation). AABB fill maps to ~60% silhouette. */
export const HERO_YAW = 0.78;
export const HERO_PITCH = 0.42;
export const HERO_FILL = 0.92;
/** Look-at bias as a fraction of AABB height (Z-up) so the HUD stays clear. */
export const HERO_Z_BIAS = 0.08;
export const WIDE_YAW = 0.72;
export const WIDE_PITCH = 0.42;
export const DEFAULT_FIT_ASPECT = 960 / 708;

export function isCompactBounds(bounds) {
  return (bounds?.radius || 0) < COMPACT_RADIUS;
}

/**
 * NDC width/height of an AABB under an MVP (no xy clip, so size is valid
 * even when the box is larger than the frustum). fillW/fillH are fractions
 * of the viewport (NDC span 2 = 100%).
 */
export function aabbNdcSpan(bounds, mvp) {
  const xs = [bounds.minX, bounds.maxX];
  const ys = [bounds.minY, bounds.maxY];
  const zs = [bounds.minZ, bounds.maxZ];
  let minNdcX = Infinity;
  let maxNdcX = -Infinity;
  let minNdcY = Infinity;
  let maxNdcY = -Infinity;
  let hits = 0;
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const [cx, cy, , cw] = transformVec4(mvp, x, y, z, 1);
        if (!(cw > 1e-8)) continue;
        const ndcX = cx / cw;
        const ndcY = cy / cw;
        if (ndcX < minNdcX) minNdcX = ndcX;
        if (ndcX > maxNdcX) maxNdcX = ndcX;
        if (ndcY < minNdcY) minNdcY = ndcY;
        if (ndcY > maxNdcY) maxNdcY = ndcY;
        hits++;
      }
    }
  }
  if (!hits) return { ndcW: 0, ndcH: 0, fillW: 0, fillH: 0, hits: 0 };
  const ndcW = maxNdcX - minNdcX;
  const ndcH = maxNdcY - minNdcY;
  return { ndcW, ndcH, fillW: ndcW / 2, fillH: ndcH / 2, hits };
}

/**
 * HUD / telemetry GPU pass display. WebGL view must not show stale
 * timestamp-query numbers from the last WebGPU frame.
 */
export function gpuTimingForView(viewMode, lastGpu) {
  if (viewMode === 'webgl') {
    return {
      visible: false,
      computeMs: null,
      resolveMs: null,
      totalMs: null,
      supported: false,
      label: 'n/a (WebGL)',
      note: 'WebGPU pass timings are hidden while three.js WebGL is the active renderer.',
    };
  }
  const supported = !!lastGpu?.supported;
  const totalMs = lastGpu?.totalMs;
  const live = supported && totalMs != null && Number.isFinite(totalMs);
  return {
    visible: live,
    computeMs: live ? lastGpu.computeMs : null,
    resolveMs: live ? lastGpu.resolveMs : null,
    totalMs: live ? totalMs : null,
    supported,
    label: live ? `${Number(totalMs).toFixed(2)} ms` : 'n/a',
    note: supported
      ? 'GPU pass time from timestamp-query (1-frame delayed). Distinct from wall-clock frame time.'
      : 'timestamp-query not exposed on this adapter; GPU pass time unavailable.',
  };
}

export class OrbitCamera {
  constructor() {
    this.target = [0, 0, 12];
    this.yaw = 0.72;
    this.pitch = 0.42;
    this.distance = 280;
    this.fovY = FOV_Y;
    this.near = Z_NEAR;
    this.far = Z_FAR;
    this.minDistance = 8;
    this.maxDistance = 4000;
    this.minPitch = 0.04;
    this.maxPitch = 1.45;
  }

  eye() {
    return orbitEye(this.target, this.yaw, this.pitch, this.distance);
  }

  viewMatrix() {
    return lookAt(this.eye(), this.target, UP);
  }

  projMatrix(aspect) {
    return perspectiveZO(this.fovY, aspect, this.near, this.far);
  }

  mvp(aspect) {
    return mat4Multiply(this.projMatrix(aspect), this.viewMatrix());
  }

  fit(bounds, aspect = DEFAULT_FIT_ASPECT) {
    const compact = isCompactBounds(bounds);
    const asp = Number.isFinite(aspect) && aspect > 0.2 ? aspect : DEFAULT_FIT_ASPECT;
    const dz = Math.max(0, bounds.maxZ - bounds.minZ);
    this.target = [
      bounds.cx,
      bounds.cy,
      bounds.cz + (compact ? dz * HERO_Z_BIAS : 0),
    ];
    if (compact) {
      this.yaw = HERO_YAW;
      this.pitch = HERO_PITCH;
      this.orbitPitchAmp = 0.08;
      this.orbitDistAmp = 0.04;
      this.distance = Math.max(bounds.radius * 0.9, 0.4);
      const fill = HERO_FILL;
      for (let i = 0; i < 8; i++) {
        this.far = Math.max(Z_FAR, this.distance * 12);
        this.near = Math.max(0.05, this.distance / 2000);
        const span = aabbNdcSpan(bounds, this.mvp(asp));
        const ndc = Math.max(span.ndcW, span.ndcH);
        if (ndc < 1e-6) break;
        this.distance *= ndc / (2 * fill);
      }
    } else {
      this.yaw = WIDE_YAW;
      this.pitch = WIDE_PITCH;
      this.orbitPitchAmp = 0.13;
      this.orbitDistAmp = 0.09;
      this.distance = Math.max(bounds.radius * 2.15, 20);
    }
    this.far = Math.max(Z_FAR, this.distance * 12);
    this.near = Math.max(compact ? 0.05 : Z_NEAR, this.distance / 2000);
    this.minDistance = Math.max(bounds.radius * 0.08, 0.05);
    this.maxDistance = Math.max(bounds.radius * 40, this.distance * 8, 4000);
    this.distance = Math.min(this.maxDistance, Math.max(this.minDistance, this.distance));
    this.fitYaw = this.yaw;
    this.fitPitch = this.pitch;
    this.fitDistance = this.distance;
    this._orbitT = 0;
  }

  orbit(dx, dy) {
    this.yaw += dx;
    this.pitch = Math.min(
      this.maxPitch,
      Math.max(this.minPitch, this.pitch + dy),
    );
  }

  pan(dx, dy) {
    const eye = this.eye();
    const fx = this.target[0] - eye[0];
    const fy = this.target[1] - eye[1];
    const fz = this.target[2] - eye[2];
    const fl = Math.hypot(fx, fy, fz) || 1;
    const z0 = -fx / fl;
    const z1 = -fy / fl;
    const z2 = -fz / fl;
    let rx = UP[1] * z2 - UP[2] * z1;
    let ry = UP[2] * z0 - UP[0] * z2;
    let rz = UP[0] * z1 - UP[1] * z0;
    const rl = Math.hypot(rx, ry, rz) || 1;
    rx /= rl;
    ry /= rl;
    rz /= rl;
    const ux = z1 * rz - z2 * ry;
    const uy = z2 * rx - z0 * rz;
    const uz = z0 * ry - z1 * rx;
    const scale = this.distance * 0.0018;
    this.target[0] += (-rx * dx + ux * dy) * scale;
    this.target[1] += (-ry * dx + uy * dy) * scale;
    this.target[2] += (-rz * dx + uz * dy) * scale;
  }

  zoom(factor) {
    this.distance = Math.min(
      this.maxDistance,
      Math.max(this.minDistance, this.distance * factor),
    );
  }

  autoOrbit(dtSec) {
    const dt = Math.min(0.05, Math.max(0, dtSec));
    this._orbitT = (this._orbitT || 0) + dt;
    const t = this._orbitT;
    const y0 = this.fitYaw ?? 0.72;
    const p0 = this.fitPitch ?? 0.42;
    const d0 = this.fitDistance ?? this.distance;
    const pitchAmp = this.orbitPitchAmp ?? 0.13;
    const distAmp = this.orbitDistAmp ?? 0.09;
    this.yaw = y0 + t * 0.52;
    this.pitch = Math.min(
      this.maxPitch,
      Math.max(this.minPitch, p0 + Math.sin(t * 0.73) * pitchAmp),
    );
    this.distance = Math.min(
      this.maxDistance,
      Math.max(this.minDistance, d0 * (1 + distAmp * Math.sin(t * 0.41))),
    );
  }

  snapshot() {
    return {
      yaw: this.yaw,
      pitch: this.pitch,
      distance: this.distance,
      target: this.target.slice(),
      eye: this.eye(),
      fovY: this.fovY,
      near: this.near,
      far: this.far,
    };
  }
}

export function attachOrbitControls(el, camera, onChange) {
  let dragging = false;
  let panning = false;
  let lastX = 0;
  let lastY = 0;
  let pointerId = null;

  const down = (e) => {
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    dragging = true;
    panning = e.shiftKey || e.button === 2 || e.button === 1;
    lastX = e.clientX;
    lastY = e.clientY;
    pointerId = e.pointerId;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    e.preventDefault();
  };

  const move = (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    if (panning) camera.pan(dx, dy);
    else camera.orbit(-dx * 0.005, dy * 0.004);
    onChange?.();
  };

  const up = (e) => {
    if (pointerId !== null && e.pointerId !== pointerId) return;
    dragging = false;
    panning = false;
    pointerId = null;
  };

  const wheel = (e) => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.08 : 0.92;
    camera.zoom(factor);
    onChange?.();
  };

  const context = (e) => e.preventDefault();

  el.addEventListener('pointerdown', down);
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener('wheel', wheel, { passive: false });
  el.addEventListener('contextmenu', context);

  return () => {
    el.removeEventListener('pointerdown', down);
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    el.removeEventListener('wheel', wheel);
    el.removeEventListener('contextmenu', context);
  };
}

/** GIS-style elevation ramp shared with WGSL (see renderer-webgpu.mjs). */
export function colormapElevation(t) {
  const x = t < 0 ? 0 : t > 1 ? 1 : t;
  let r;
  let g;
  let b;
  if (x < 0.18) {
    const u = x / 0.18;
    r = 18 + u * 20;
    g = 70 + u * 90;
    b = 120 + u * 40;
  } else if (x < 0.42) {
    const u = (x - 0.18) / 0.24;
    r = 38 + u * 70;
    g = 130 + u * 70;
    b = 55 - u * 20;
  } else if (x < 0.68) {
    const u = (x - 0.42) / 0.26;
    r = 160 + u * 50;
    g = 150 - u * 40;
    b = 70 - u * 20;
  } else if (x < 0.88) {
    const u = (x - 0.68) / 0.2;
    r = 170 + u * 40;
    g = 155 + u * 35;
    b = 140 + u * 40;
  } else {
    const u = (x - 0.88) / 0.12;
    r = 220 + u * 30;
    g = 220 + u * 30;
    b = 225 + u * 25;
  }
  return [r / 255, g / 255, b / 255];
}

export function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (hi - i) + sorted[hi] * (i - lo);
}

export class FrameStats {
  constructor(windowSize = 120) {
    this.windowSize = windowSize;
    this.dts = [];
    this.lastTs = 0;
  }

  push(nowMs) {
    if (this.lastTs > 0) {
      const dt = nowMs - this.lastTs;
      if (dt > 0 && dt < 1000) {
        this.dts.push(dt);
        if (this.dts.length > this.windowSize) this.dts.shift();
      }
    }
    this.lastTs = nowMs;
  }

  snapshot() {
    const dts = this.dts.slice().sort((a, b) => a - b);
    const n = dts.length;
    const mean = n ? dts.reduce((s, v) => s + v, 0) / n : 0;
    return {
      samples: n,
      fps: mean > 0 ? 1000 / mean : 0,
      frameTimeMs: {
        last: n ? this.dts[this.dts.length - 1] : 0,
        median: percentile(dts, 0.5),
        p95: percentile(dts, 0.95),
        mean,
      },
    };
  }
}
