/**
 * Local-only LAS/LAZ (and auto-detected point clouds) via wasm-spatial-core.
 * pkg/ lives at ../../pkg relative to this file — the same layout locally
 * and on GitHub Pages (`_site/examples/` + `_site/pkg/`).
 */

import { computeBounds } from './math.mjs';
import { elevationColors } from './generate.mjs';
import {
  tryParseCopcHeader,
  streamCopcPositions,
} from '../shared/pc-bindings.mjs';

export function pkgModuleUrl() {
  return new URL('../../pkg/wasm_spatial_core.js', import.meta.url).href;
}

export async function tryLoadWasm() {
  const url = pkgModuleUrl();
  const hint =
    'Local pkg/ is missing or failed to load. From the repo root run `npm run build:pkg` (wasm-pack → pkg/). GitHub Pages ships pkg/ next to examples/, so this path is ../../pkg/wasm_spatial_core.js. Synthetic clouds do not need WASM.';
  try {
    const probe = await fetch(url);
    if (!probe.ok) {
      return {
        ok: false,
        wasm: null,
        url,
        error: `pkg module HTTP ${probe.status}`,
        hint,
      };
    }
  } catch (e) {
    return {
      ok: false,
      wasm: null,
      url,
      error: e && e.message ? e.message : String(e),
      hint,
    };
  }
  try {
    const mod = await import(url);
    if (typeof mod.default === 'function') {
      await mod.default();
    }
    return { ok: true, wasm: mod, url };
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    return {
      ok: false,
      wasm: null,
      url,
      error: message,
      hint,
    };
  }
}

function copyCloud(cloud, source) {
  const positions = new Float32Array(cloud.positions);
  const raw = cloud.colors;
  const colors =
    raw && raw.length === positions.length
      ? new Uint8Array(raw)
      : elevationColors(positions);
  if (typeof cloud.free === 'function') cloud.free();
  return {
    positions,
    colors,
    count: (positions.length / 3) | 0,
    bounds: computeBounds(positions),
    source,
    kind: 'las',
  };
}

export async function parseLocalPointCloud(wasm, bytes, fileName, onProgress) {
  if (!wasm) {
    throw new Error('WASM module is not loaded');
  }
  const name = fileName || 'cloud.las';
  const lower = name.toLowerCase();

  if (typeof wasm.parseCopcHeader === 'function' && lower.endsWith('.laz')) {
    const copc = tryParseCopcHeader(wasm, bytes);
    if (copc) {
      const streamed = await streamCopcPositions(wasm, bytes, copc, {
        onProgress: (done, total) => onProgress?.(done, total, 'copc'),
      });
      const colors = streamed.colors?.length
        ? streamed.colors
        : elevationColors(streamed.positions);
      return {
        positions: streamed.positions,
        colors,
        count: streamed.pointCount,
        bounds: computeBounds(streamed.positions),
        source: name,
        kind: 'copc',
      };
    }
  }

  if (typeof wasm.parseLasPointsWithProgress === 'function') {
    try {
      const cloud = wasm.parseLasPointsWithProgress(bytes, (done, total) => {
        onProgress?.(done, total, 'las');
      });
      return copyCloud(cloud, name);
    } catch {
      /* fall through to auto-detect */
    }
  }

  if (typeof wasm.parsePointCloudAuto === 'function') {
    const cloud = wasm.parsePointCloudAuto(bytes);
    return copyCloud(cloud, name);
  }

  if (typeof wasm.parseLasPoints === 'function') {
    const cloud = wasm.parseLasPoints(bytes);
    return copyCloud(cloud, name);
  }

  throw new Error(
    'This WASM build does not export parseLasPoints / parsePointCloudAuto. Rebuild with the point-cloud feature.',
  );
}
