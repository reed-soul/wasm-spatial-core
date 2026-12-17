/**
 * WebGPU 3D compute splat: project points with MVP, pack (depth<<32 | id),
 * atomicStoreMin per pixel, resolve the winner's colour.
 *
 * atomic64 path requires adapter.features.has("atomic-vec2u-min-max").
 * 32-bit (16+16) path uses standard atomic<u32> and works without that feature.
 * Never a Chrome version check.
 */

import {
  FEATURE_NAME,
  WGSL_ENABLE,
  WORKGROUP_SIZE,
} from '../webgpu-atomic64-lab/splat.mjs';
import {
  DEPTH_SCALE,
  Z_FAR,
  Z_NEAR,
  computeDispatch2D,
} from './math.mjs';

export { FEATURE_NAME, computeDispatch2D };

const UNIFORM_SIZE = 256;
const BG = [0.051, 0.067, 0.09, 1];

/**
 * Bind group 0 indices for each pipeline. Must match statically used
 * `@binding(N)` in the corresponding WGSL — `layout: 'auto'` omits unused
 * declarations, so extra createBindGroup entries fail validation.
 */
export const SPLAT_BIND_INDICES = Object.freeze([0, 1, 3]);
export const RESOLVE_BIND_INDICES = Object.freeze([0, 1, 2, 3]);

export const SPLAT_WGSL = `enable ${WGSL_ENABLE};

struct Params {
  mvp: mat4x4<f32>,
  width: u32,
  height: u32,
  point_count: u32,
  color_mode: u32,
  elev_min: f32,
  elev_max: f32,
  point_size: u32,
  _pad: u32,
  z_near: f32,
  z_far: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> positions: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> closest: array<atomic<vec2u>>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn splat(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(num_workgroups) numWorkgroups: vec3u,
) {
  let i = gid.y * (numWorkgroups.x * ${WORKGROUP_SIZE}u) + gid.x;
  if (i >= params.point_count) { return; }
  let p = positions[i];
  let clip = params.mvp * vec4f(p.xyz, 1.0);
  if (clip.w <= 0.0) { return; }
  let ndc = clip.xyz / clip.w;
  if (ndc.x < -1.0 || ndc.x > 1.0 || ndc.y < -1.0 || ndc.y > 1.0 || ndc.z < 0.0 || ndc.z > 1.0) {
    return;
  }
  let fx = (ndc.x * 0.5 + 0.5) * f32(params.width);
  let fy = (0.5 - ndc.y * 0.5) * f32(params.height);
  if (fx < 0.0 || fy < 0.0) { return; }
  let x = u32(fx);
  let y = u32(fy);
  if (x >= params.width || y >= params.height) { return; }
  let depth = min(0xfffffffeu, u32(clamp(ndc.z, 0.0, 1.0) * ${DEPTH_SCALE}.0));
  let packed = vec2u(i, depth);
  let idx = y * params.width + x;
  atomicStoreMin(&closest[idx], packed);
  if (params.point_size >= 2u) {
    if (x + 1u < params.width) {
      atomicStoreMin(&closest[idx + 1u], packed);
    }
    if (y + 1u < params.height) {
      atomicStoreMin(&closest[idx + params.width], packed);
    }
    if (x + 1u < params.width && y + 1u < params.height) {
      atomicStoreMin(&closest[idx + params.width + 1u], packed);
    }
  }
}
`;

export const RESOLVE_WGSL = `
struct Params {
  mvp: mat4x4<f32>,
  width: u32,
  height: u32,
  point_count: u32,
  color_mode: u32,
  elev_min: f32,
  elev_max: f32,
  point_size: u32,
  _pad: u32,
  z_near: f32,
  z_far: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> positions: array<vec4f>;
@group(0) @binding(2) var<storage, read> colors: array<u32>;
@group(0) @binding(3) var<storage, read> closest: array<vec2u>;

fn colormap(t_: f32) -> vec3f {
  let t = clamp(t_, 0.0, 1.0);
  if (t < 0.18) {
    let u = t / 0.18;
    return vec3f(0.07 + u * 0.08, 0.27 + u * 0.35, 0.47 + u * 0.16);
  }
  if (t < 0.42) {
    let u = (t - 0.18) / 0.24;
    return vec3f(0.15 + u * 0.27, 0.51 + u * 0.27, 0.22);
  }
  if (t < 0.68) {
    let u = (t - 0.42) / 0.26;
    return vec3f(0.63 + u * 0.20, 0.59 - u * 0.16, 0.27 - u * 0.08);
  }
  if (t < 0.88) {
    let u = (t - 0.68) / 0.20;
    return vec3f(0.67 + u * 0.16, 0.61 + u * 0.14, 0.55 + u * 0.16);
  }
  let u = (t - 0.88) / 0.12;
  return vec3f(0.86 + u * 0.12, 0.86 + u * 0.12, 0.88 + u * 0.10);
}

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0),
  );
  return vec4f(p[vi], 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let x = u32(pos.x);
  let y = u32(pos.y);
  if (x >= params.width || y >= params.height) {
    return vec4f(${BG[0]}, ${BG[1]}, ${BG[2]}, 1.0);
  }
  let packed = closest[y * params.width + x];
  if (packed.x == 0xffffffffu && packed.y == 0xffffffffu) {
    return vec4f(${BG[0]}, ${BG[1]}, ${BG[2]}, 1.0);
  }
  let id = packed.x;
  if (params.color_mode == 0u) {
    let c = colors[id];
    let r = f32(c & 0xffu) / 255.0;
    let g = f32((c >> 8u) & 0xffu) / 255.0;
    let b = f32((c >> 16u) & 0xffu) / 255.0;
    return vec4f(r, g, b, 1.0);
  }
  if (params.color_mode == 1u) {
    let z = positions[id].z;
    let t = (z - params.elev_min) / max(params.elev_max - params.elev_min, 1e-5);
    return vec4f(colormap(t), 1.0);
  }
  let ndc_z = f32(packed.y) / ${DEPTH_SCALE}.0;
  let view_z = (params.z_near * params.z_far)
    / max(params.z_far - ndc_z * (params.z_far - params.z_near), 1e-5);
  let t = clamp(
    (view_z - params.z_near) / max(params.z_far - params.z_near, 1e-5),
    0.0,
    1.0,
  );
  return vec4f(colormap(t), 1.0);
}
`;

/**
 * Intentionally lossy 32-bit splat: 16-bit depth in the high half, 16-bit
 * truncated point id in the low half. atomicMin on u32. IDs wrap at 65536 —
 * that is the visual demo vs atomic64.
 */
export const SPLAT32_BIND_INDICES = Object.freeze([0, 1, 3]);
export const RESOLVE32_BIND_INDICES = Object.freeze([0, 1, 2, 3]);

export const SPLAT32_WGSL = `
struct Params {
  mvp: mat4x4<f32>,
  width: u32,
  height: u32,
  point_count: u32,
  color_mode: u32,
  elev_min: f32,
  elev_max: f32,
  point_size: u32,
  _pad: u32,
  z_near: f32,
  z_far: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> positions: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> closest: array<atomic<u32>>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn splat(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(num_workgroups) numWorkgroups: vec3u,
) {
  let i = gid.y * (numWorkgroups.x * ${WORKGROUP_SIZE}u) + gid.x;
  if (i >= params.point_count) { return; }
  let p = positions[i];
  let clip = params.mvp * vec4f(p.xyz, 1.0);
  if (clip.w <= 0.0) { return; }
  let ndc = clip.xyz / clip.w;
  if (ndc.x < -1.0 || ndc.x > 1.0 || ndc.y < -1.0 || ndc.y > 1.0 || ndc.z < 0.0 || ndc.z > 1.0) {
    return;
  }
  let fx = (ndc.x * 0.5 + 0.5) * f32(params.width);
  let fy = (0.5 - ndc.y * 0.5) * f32(params.height);
  if (fx < 0.0 || fy < 0.0) { return; }
  let x = u32(fx);
  let y = u32(fy);
  if (x >= params.width || y >= params.height) { return; }
  let depth16 = min(0xfffeu, u32(clamp(ndc.z, 0.0, 1.0) * 65534.0));
  let packed = (depth16 << 16u) | (i & 0xffffu);
  let idx = y * params.width + x;
  atomicMin(&closest[idx], packed);
  if (params.point_size >= 2u) {
    if (x + 1u < params.width) {
      atomicMin(&closest[idx + 1u], packed);
    }
    if (y + 1u < params.height) {
      atomicMin(&closest[idx + params.width], packed);
    }
    if (x + 1u < params.width && y + 1u < params.height) {
      atomicMin(&closest[idx + params.width + 1u], packed);
    }
  }
}
`;

export const RESOLVE32_WGSL = `
struct Params {
  mvp: mat4x4<f32>,
  width: u32,
  height: u32,
  point_count: u32,
  color_mode: u32,
  elev_min: f32,
  elev_max: f32,
  point_size: u32,
  _pad: u32,
  z_near: f32,
  z_far: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> positions: array<vec4f>;
@group(0) @binding(2) var<storage, read> colors: array<u32>;
@group(0) @binding(3) var<storage, read> closest: array<u32>;

fn colormap(t_: f32) -> vec3f {
  let t = clamp(t_, 0.0, 1.0);
  if (t < 0.18) {
    let u = t / 0.18;
    return vec3f(0.07 + u * 0.08, 0.27 + u * 0.35, 0.47 + u * 0.16);
  }
  if (t < 0.42) {
    let u = (t - 0.18) / 0.24;
    return vec3f(0.15 + u * 0.27, 0.51 + u * 0.27, 0.22);
  }
  if (t < 0.68) {
    let u = (t - 0.42) / 0.26;
    return vec3f(0.63 + u * 0.20, 0.59 - u * 0.16, 0.27 - u * 0.08);
  }
  if (t < 0.88) {
    let u = (t - 0.68) / 0.20;
    return vec3f(0.67 + u * 0.16, 0.61 + u * 0.14, 0.55 + u * 0.16);
  }
  let u = (t - 0.88) / 0.12;
  return vec3f(0.86 + u * 0.12, 0.86 + u * 0.12, 0.88 + u * 0.10);
}

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0),
  );
  return vec4f(p[vi], 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let x = u32(pos.x);
  let y = u32(pos.y);
  if (x >= params.width || y >= params.height) {
    return vec4f(${BG[0]}, ${BG[1]}, ${BG[2]}, 1.0);
  }
  let packed = closest[y * params.width + x];
  if (packed == 0xffffffffu) {
    return vec4f(${BG[0]}, ${BG[1]}, ${BG[2]}, 1.0);
  }
  let id = packed & 0xffffu;
  if (params.color_mode == 0u) {
    let c = colors[id];
    let r = f32(c & 0xffu) / 255.0;
    let g = f32((c >> 8u) & 0xffu) / 255.0;
    let b = f32((c >> 16u) & 0xffu) / 255.0;
    return vec4f(r, g, b, 1.0);
  }
  if (params.color_mode == 1u) {
    let z = positions[id].z;
    let t = (z - params.elev_min) / max(params.elev_max - params.elev_min, 1e-5);
    return vec4f(colormap(t), 1.0);
  }
  let ndc_z = f32(packed >> 16u) / 65534.0;
  let view_z = (params.z_near * params.z_far)
    / max(params.z_far - ndc_z * (params.z_far - params.z_near), 1e-5);
  let t = clamp(
    (view_z - params.z_near) / max(params.z_far - params.z_near, 1e-5),
    0.0,
    1.0,
  );
  return vec4f(colormap(t), 1.0);
}
`;

/** Positions are vec4f (16 bytes). */
export function maxPointsForStorageLimit(maxStorageBufferBindingSize) {
  const cap = Math.max(16, Number(maxStorageBufferBindingSize) || 128 * 1024 * 1024);
  return Math.floor(cap / 16);
}

function assertOk(info, label) {
  if (!info || typeof info.messages === 'undefined') return;
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length) {
    throw new Error(
      `${label} WGSL: ${errors.map((e) => e.message).join('; ')}`,
    );
  }
}

function packColors(rgb) {
  const n = (rgb.length / 3) | 0;
  const out = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    out[i] =
      (rgb[o] & 255) |
      ((rgb[o + 1] & 255) << 8) |
      ((rgb[o + 2] & 255) << 16) |
      0xff000000;
  }
  return out;
}

function packPositions(xyz) {
  const n = (xyz.length / 3) | 0;
  const out = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    out[i * 4] = xyz[i * 3];
    out[i * 4 + 1] = xyz[i * 3 + 1];
    out[i * 4 + 2] = xyz[i * 3 + 2];
  }
  return out;
}

function adapterLimitBlob(adapter) {
  const requiredLimits = {};
  const maxStorage = adapter.limits?.maxStorageBufferBindingSize;
  const maxBuffer = adapter.limits?.maxBufferSize;
  if (Number.isFinite(maxStorage) && maxStorage > 0) {
    requiredLimits.maxStorageBufferBindingSize = maxStorage;
  }
  if (Number.isFinite(maxBuffer) && maxBuffer > 0) {
    requiredLimits.maxBufferSize = maxBuffer;
  }
  return requiredLimits;
}

async function requestPointCloudDevice(adapter, features, limits) {
  const desc = { label: 'webgpu-pointcloud-3d' };
  if (features.length) desc.requiredFeatures = features;
  if (limits && Object.keys(limits).length) desc.requiredLimits = limits;
  return adapter.requestDevice(desc);
}

export class WebGpuSplatRenderer {
  constructor() {
    this.ok = false;
    this.reason = null;
    this.canvas = null;
    this.device = null;
    this.context = null;
    this.format = null;
    this.hasTimestamp = false;
    this.hasAtomic64 = false;
    this.packing = 'atomic64';
    this.maxPointCapacity = 0;
    this.clampedFrom = null;
    this.deviceLimits = null;
    this.colorMode = 1;
    this.pointSize = 1;
    this.pointCount = 0;
    this.elevMin = 0;
    this.elevMax = 1;
    this.zNear = Z_NEAR;
    this.zFar = Z_FAR;
    this.width = 0;
    this.height = 0;
    this.maxWorkgroupsPerDim = 65535;
    this.lastDispatch = { wgX: 0, wgY: 0, workgroupSize: WORKGROUP_SIZE };
    this.lastGpu = { computeMs: null, resolveMs: null, supported: false };
    this._queryEpoch = 0;
    this.lost = false;
  }

  static async tryCreate(canvas, adapter) {
    const renderer = new WebGpuSplatRenderer();
    renderer.canvas = canvas;
    if (!adapter) {
      renderer.reason = 'no GPU adapter';
      return renderer;
    }
    const hasFeature = adapter.features.has(FEATURE_NAME);
    const hasTimestamp = adapter.features.has('timestamp-query');
    const limits = adapterLimitBlob(adapter);
    const with64 = [];
    if (hasFeature) with64.push(FEATURE_NAME);
    if (hasTimestamp) with64.push('timestamp-query');
    const without64 = hasTimestamp ? ['timestamp-query'] : [];
    try {
      let device;
      let usedFeature = hasFeature;
      try {
        device = await requestPointCloudDevice(adapter, with64, limits);
      } catch {
        try {
          device = await requestPointCloudDevice(adapter, with64, null);
        } catch (inner) {
          if (!hasFeature) throw inner;
          device = await requestPointCloudDevice(adapter, without64, limits);
          usedFeature = false;
        }
      }
      device.lost.then((info) => {
        renderer.lost = true;
        renderer.reason = `device lost: ${info.reason} ${info.message}`;
      });
      const hasAtomic64 = usedFeature && device.features.has(FEATURE_NAME);
      await renderer._init(device, hasTimestamp, hasAtomic64);
      renderer.ok = true;
      renderer.hasTimestamp = hasTimestamp;
      renderer.hasAtomic64 = hasAtomic64;
      renderer.lastGpu.supported = hasTimestamp;
      if (!hasAtomic64) {
        renderer.packing = 'u32';
        renderer.reason = hasFeature
          ? `device created without ${FEATURE_NAME}; 32-bit (16+16) splat is available`
          : `adapter.features.has("${FEATURE_NAME}") is false; 32-bit (16+16) splat is available`;
      }
    } catch (e) {
      renderer.reason = e && e.message ? e.message : String(e);
    }
    return renderer;
  }

  _clearGpuTiming() {
    this._queryEpoch += 1;
    this.lastGpu = {
      computeMs: null,
      resolveMs: null,
      totalMs: null,
      supported: this.hasTimestamp,
    };
  }

  async _init(device, hasTimestamp, hasAtomic64 = true) {
    this.device = device;
    this.hasAtomic64 = hasAtomic64;
    this.packing = hasAtomic64 ? 'atomic64' : 'u32';
    this.maxWorkgroupsPerDim = Math.max(
      1,
      device.limits?.maxComputeWorkgroupsPerDimension || 65535,
    );
    this.maxPointCapacity = maxPointsForStorageLimit(
      device.limits?.maxStorageBufferBindingSize,
    );
    this.deviceLimits = {
      maxStorageBufferBindingSize: device.limits?.maxStorageBufferBindingSize ?? null,
      maxBufferSize: device.limits?.maxBufferSize ?? null,
      maxComputeWorkgroupsPerDimension: this.maxWorkgroupsPerDim,
    };
    this.context = this.canvas.getContext('webgpu');
    if (!this.context) throw new Error('canvas.getContext("webgpu") returned null');
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({
      device,
      format: this.format,
      alphaMode: 'opaque',
    });

    if (hasAtomic64) {
      const splatMod = device.createShaderModule({
        label: 'pc3d-splat',
        code: SPLAT_WGSL,
      });
      const resolveMod = device.createShaderModule({
        label: 'pc3d-resolve',
        code: RESOLVE_WGSL,
      });
      if (typeof splatMod.getCompilationInfo === 'function') {
        assertOk(await splatMod.getCompilationInfo(), 'splat');
        assertOk(await resolveMod.getCompilationInfo(), 'resolve');
      }
      this.splatPipeline = device.createComputePipeline({
        label: 'pc3d-splat-pipe',
        layout: 'auto',
        compute: { module: splatMod, entryPoint: 'splat' },
      });
      this.resolvePipeline = device.createRenderPipeline({
        label: 'pc3d-resolve-pipe',
        layout: 'auto',
        vertex: { module: resolveMod, entryPoint: 'vs' },
        fragment: {
          module: resolveMod,
          entryPoint: 'fs',
          targets: [{ format: this.format }],
        },
        primitive: { topology: 'triangle-list' },
      });
    }

    const splat32Mod = device.createShaderModule({
      label: 'pc3d-splat-u32',
      code: SPLAT32_WGSL,
    });
    const resolve32Mod = device.createShaderModule({
      label: 'pc3d-resolve-u32',
      code: RESOLVE32_WGSL,
    });
    if (typeof splat32Mod.getCompilationInfo === 'function') {
      assertOk(await splat32Mod.getCompilationInfo(), 'splat32');
      assertOk(await resolve32Mod.getCompilationInfo(), 'resolve32');
    }
    this.splat32Pipeline = device.createComputePipeline({
      label: 'pc3d-splat32-pipe',
      layout: 'auto',
      compute: { module: splat32Mod, entryPoint: 'splat' },
    });
    this.resolve32Pipeline = device.createRenderPipeline({
      label: 'pc3d-resolve32-pipe',
      layout: 'auto',
      vertex: { module: resolve32Mod, entryPoint: 'vs' },
      fragment: {
        module: resolve32Mod,
        entryPoint: 'fs',
        targets: [{ format: this.format }],
      },
      primitive: { topology: 'triangle-list' },
    });

    this.uniformBuffer = device.createBuffer({
      label: 'pc3d-params',
      size: UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.uniformData = new ArrayBuffer(UNIFORM_SIZE);
    this.uniformF32 = new Float32Array(this.uniformData);
    this.uniformU32 = new Uint32Array(this.uniformData);

    if (hasTimestamp) {
      this.querySet = device.createQuerySet({ type: 'timestamp', count: 4 });
      this.queryBuffer = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      this.queryRead = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      this._queryPending = false;
    }
  }

  setColorMode(mode) {
    this.colorMode = mode === 'rgb' ? 0 : mode === 'depth' ? 2 : 1;
  }

  setPointSize(size) {
    this.pointSize = size >= 2 ? 2 : 1;
  }

  setPacking(mode) {
    const next = mode === 'u32' ? 'u32' : 'atomic64';
    if (next === 'atomic64' && !this.hasAtomic64) return false;
    if (this.packing !== next) {
      this.packing = next;
      this._bindDirty = true;
    }
    return true;
  }

  setCloud(positions, colors, bounds) {
    const device = this.device;
    const requested = (positions.length / 3) | 0;
    const cap = this.maxPointCapacity > 0 ? this.maxPointCapacity : requested;
    const n = requested > cap ? cap : requested;
    this.clampedFrom = requested > n ? requested : null;
    this.pointCount = n;
    this.lastDispatch = computeDispatch2D(
      n,
      WORKGROUP_SIZE,
      this.maxWorkgroupsPerDim,
    );
    this.elevMin = bounds.minZ;
    this.elevMax = bounds.maxZ;
    const posSrc = n === requested ? positions : positions.subarray(0, n * 3);
    const colSrc = n === requested ? colors : colors.subarray(0, n * 3);
    const pos4 = packPositions(posSrc);
    const col = packColors(colSrc);

    this.posBuffer?.destroy();
    this.colorBuffer?.destroy();
    this.posBuffer = device.createBuffer({
      label: 'pc3d-pos',
      size: pos4.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.colorBuffer = device.createBuffer({
      label: 'pc3d-col',
      size: Math.max(4, col.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.posBuffer, 0, pos4);
    if (col.byteLength) device.queue.writeBuffer(this.colorBuffer, 0, col);
    this._bindDirty = true;
    this._clearGpuTiming();
  }

  resize(width, height) {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (w === this.width && h === this.height && this.closestBuffer) return;
    this.width = w;
    this.height = h;
    this.canvas.width = w;
    this.canvas.height = h;
    const device = this.device;
    const binBytes = w * h * 8;
    const binBytes32 = w * h * 4;
    for (const buf of [
      this.closestBuffer,
      this.displayBuffer,
      this.emptyBuffer,
      this.closest32Buffer,
      this.display32Buffer,
      this.empty32Buffer,
    ]) {
      buf?.destroy();
    }
    this.closestBuffer = device.createBuffer({
      label: 'pc3d-closest',
      size: binBytes,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
    this.displayBuffer = device.createBuffer({
      label: 'pc3d-display',
      size: binBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.emptyBuffer = device.createBuffer({
      label: 'pc3d-empty',
      size: binBytes,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    this.closest32Buffer = device.createBuffer({
      label: 'pc3d-closest32',
      size: binBytes32,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
    this.display32Buffer = device.createBuffer({
      label: 'pc3d-display32',
      size: binBytes32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.empty32Buffer = device.createBuffer({
      label: 'pc3d-empty32',
      size: binBytes32,
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    const empty = new Uint32Array(w * h * 2);
    empty.fill(0xffffffff);
    device.queue.writeBuffer(this.emptyBuffer, 0, empty);
    const empty32 = new Uint32Array(w * h);
    empty32.fill(0xffffffff);
    device.queue.writeBuffer(this.empty32Buffer, 0, empty32);
    this._bindDirty = true;
  }

  _writeParams(mvp) {
    this.uniformF32.set(mvp, 0);
    this.uniformU32[16] = this.width;
    this.uniformU32[17] = this.height;
    this.uniformU32[18] = this.pointCount;
    this.uniformU32[19] = this.colorMode;
    this.uniformF32[20] = this.elevMin;
    this.uniformF32[21] = this.elevMax;
    this.uniformU32[22] = this.pointSize;
    this.uniformU32[23] = 0;
    this.uniformF32[24] = this.zNear;
    this.uniformF32[25] = this.zFar;
    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformData);
  }

  _ensureBindGroups() {
    if (
      !this._bindDirty &&
      this.splat32Bind &&
      this.resolve32Bind &&
      (!this.hasAtomic64 || (this.splatBind && this.resolveBind))
    ) {
      return;
    }
    if (!this.posBuffer || !this.closest32Buffer) return;
    const splat32Buffers = {
      0: this.uniformBuffer,
      1: this.posBuffer,
      3: this.closest32Buffer,
    };
    const resolve32Buffers = {
      0: this.uniformBuffer,
      1: this.posBuffer,
      2: this.colorBuffer,
      3: this.display32Buffer,
    };
    this.splat32Bind = this.device.createBindGroup({
      layout: this.splat32Pipeline.getBindGroupLayout(0),
      entries: SPLAT32_BIND_INDICES.map((binding) => ({
        binding,
        resource: { buffer: splat32Buffers[binding] },
      })),
    });
    this.resolve32Bind = this.device.createBindGroup({
      layout: this.resolve32Pipeline.getBindGroupLayout(0),
      entries: RESOLVE32_BIND_INDICES.map((binding) => ({
        binding,
        resource: { buffer: resolve32Buffers[binding] },
      })),
    });
    if (this.hasAtomic64 && this.closestBuffer) {
      const splatBuffers = {
        0: this.uniformBuffer,
        1: this.posBuffer,
        3: this.closestBuffer,
      };
      const resolveBuffers = {
        0: this.uniformBuffer,
        1: this.posBuffer,
        2: this.colorBuffer,
        3: this.displayBuffer,
      };
      this.splatBind = this.device.createBindGroup({
        layout: this.splatPipeline.getBindGroupLayout(0),
        entries: SPLAT_BIND_INDICES.map((binding) => ({
          binding,
          resource: { buffer: splatBuffers[binding] },
        })),
      });
      this.resolveBind = this.device.createBindGroup({
        layout: this.resolvePipeline.getBindGroupLayout(0),
        entries: RESOLVE_BIND_INDICES.map((binding) => ({
          binding,
          resource: { buffer: resolveBuffers[binding] },
        })),
      });
    }
    this._bindDirty = false;
  }

  render(mvp, zNear = this.zNear, zFar = this.zFar) {
    if (!this.ok || this.lost || !this.pointCount) return;
    const use32 = this.packing === 'u32' || !this.hasAtomic64;
    if (use32 && !this.closest32Buffer) return;
    if (!use32 && !this.closestBuffer) return;
    if (Number.isFinite(zNear) && zNear > 0) this.zNear = zNear;
    if (Number.isFinite(zFar) && zFar > this.zNear) this.zFar = zFar;
    this._writeParams(mvp);
    this._ensureBindGroups();
    const splatBind = use32 ? this.splat32Bind : this.splatBind;
    const resolveBind = use32 ? this.resolve32Bind : this.resolveBind;
    const splatPipe = use32 ? this.splat32Pipeline : this.splatPipeline;
    const resolvePipe = use32 ? this.resolve32Pipeline : this.resolvePipeline;
    const closest = use32 ? this.closest32Buffer : this.closestBuffer;
    const display = use32 ? this.display32Buffer : this.displayBuffer;
    const empty = use32 ? this.empty32Buffer : this.emptyBuffer;
    const binBytes = this.width * this.height * (use32 ? 4 : 8);
    if (!splatBind || !resolveBind || !closest) return;

    const device = this.device;
    const encoder = device.createCommandEncoder({ label: 'pc3d-frame' });
    encoder.copyBufferToBuffer(empty, 0, closest, 0, binBytes);

    const ts = this.querySet && !this._queryPending
      ? {
          splat: {
            querySet: this.querySet,
            beginningOfPassWriteIndex: 0,
            endOfPassWriteIndex: 1,
          },
          resolve: {
            querySet: this.querySet,
            beginningOfPassWriteIndex: 2,
            endOfPassWriteIndex: 3,
          },
        }
      : { splat: undefined, resolve: undefined };

    const dispatch = computeDispatch2D(
      this.pointCount,
      WORKGROUP_SIZE,
      this.maxWorkgroupsPerDim,
    );
    this.lastDispatch = dispatch;
    const splatPass = encoder.beginComputePass({
      label: use32 ? 'pc3d-splat32' : 'pc3d-splat',
      timestampWrites: ts.splat,
    });
    splatPass.setPipeline(splatPipe);
    splatPass.setBindGroup(0, splatBind);
    splatPass.dispatchWorkgroups(dispatch.wgX, dispatch.wgY);
    splatPass.end();

    encoder.copyBufferToBuffer(closest, 0, display, 0, binBytes);

    const view = this.context.getCurrentTexture().createView();
    const resolvePass = encoder.beginRenderPass({
      label: use32 ? 'pc3d-resolve32' : 'pc3d-resolve',
      colorAttachments: [
        {
          view,
          clearValue: { r: BG[0], g: BG[1], b: BG[2], a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      timestampWrites: ts.resolve,
    });
    resolvePass.setPipeline(resolvePipe);
    resolvePass.setBindGroup(0, resolveBind);
    resolvePass.draw(3);
    resolvePass.end();

    if (ts.splat && this.queryBuffer) {
      encoder.resolveQuerySet(this.querySet, 0, 4, this.queryBuffer, 0);
      encoder.copyBufferToBuffer(this.queryBuffer, 0, this.queryRead, 0, 32);
    }

    device.queue.submit([encoder.finish()]);
    this._readTimestamps(!!ts.splat);
  }

  _readTimestamps(submitted) {
    if (!submitted || !this.queryRead || this._queryPending) return;
    this._queryPending = true;
    const epoch = this._queryEpoch;
    const buf = this.queryRead;
    buf.mapAsync(GPUMapMode.READ).then(
      () => {
        const ns = new BigInt64Array(buf.getMappedRange().slice(0));
        buf.unmap();
        this._queryPending = false;
        if (epoch !== this._queryEpoch) return;
        const computeMs = Number(ns[1] - ns[0]) / 1e6;
        const resolveMs = Number(ns[3] - ns[2]) / 1e6;
        if (Number.isFinite(computeMs) && computeMs >= 0 && computeMs < 1e6) {
          this.lastGpu = {
            computeMs,
            resolveMs,
            totalMs: computeMs + resolveMs,
            supported: true,
          };
        }
      },
      () => {
        this._queryPending = false;
      },
    );
  }

  sampleNonBlank() {
    const src = this.canvas;
    const w = Math.min(48, src.width);
    const h = Math.min(48, src.height);
    if (!w || !h) return { nonBlank: false, max: 0, colored: 0 };
    if (!this._sample) this._sample = document.createElement('canvas');
    this._sample.width = w;
    this._sample.height = h;
    const ctx = this._sample.getContext('2d', { willReadFrequently: true });
    try {
      ctx.drawImage(src, 0, 0, w, h);
    } catch {
      return { nonBlank: false, max: 0, colored: 0, error: 'drawImage failed' };
    }
    const data = ctx.getImageData(0, 0, w, h).data;
    let max = 0;
    let colored = 0;
    for (let i = 0; i < data.length; i += 4) {
      const v = data[i] + data[i + 1] + data[i + 2];
      if (v > max) max = v;
      if (v > 90) colored++;
    }
    return { nonBlank: colored > 8, max, colored, samples: w * h };
  }

  destroy() {
    for (const buf of [
      this.posBuffer,
      this.colorBuffer,
      this.closestBuffer,
      this.displayBuffer,
      this.emptyBuffer,
      this.closest32Buffer,
      this.display32Buffer,
      this.empty32Buffer,
      this.uniformBuffer,
      this.queryBuffer,
      this.queryRead,
    ]) {
      try {
        buf?.destroy();
      } catch {
        /* ignore */
      }
    }
    try {
      this.querySet?.destroy();
    } catch {
      /* ignore */
    }
    try {
      this.device?.destroy();
    } catch {
      /* ignore */
    }
    this.ok = false;
  }
}
