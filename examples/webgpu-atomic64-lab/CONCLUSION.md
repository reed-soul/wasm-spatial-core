# What `atomic-vec2u-min-max` means for the point-cloud products

One page. Lab only — not a ship decision.

## What was proven

The 64-bit atomic is a **packed min/max**, not a full `u64` ISA. Official
layout (Chrome blog, verified 2026-12-16): component 0 = low 32 bits (payload /
point id), component 1 = high 32 bits (depth). `atomicStoreMin` has no return
value and no `atomicLoad`; readback is a later copy. Depth ties resolve as
**smaller id wins**.

This lab is a **compute splat** (proposal 3b): synthetic points write
`depth||id` into per-bin storage. It is not a triangle visibility buffer and
not Nanite.

Correctness gate is **GPU winner ids vs a CPU `u64` min**, including overlap
and equal-depth ties. Feature availability is
`adapter.features.has("atomic-vec2u-min-max")`, never a Chrome version number.
ChromeStatus ships at 157; Intent to Ship estimated 156 — both are
documentation, not the check. Firefox and Safari do not ship it; even Chrome
157+ can lack the GPU/driver bit.

## What it does not replace

`wasm-spatial-core` is a preprocessing engine (LAS → octree → 3D Tiles). GIS
Toolbox point-cloud preview is **terrio WASM + three.js `Points` /
`WebGLRenderer`**. This atomic does not move file-size limits, WASM heap, LOD,
COPC range fetch, or tileset build cost. Viewer frustum / point size stays in
the viewer ([ENGINE_BOUNDARY.md](../../docs/ENGINE_BOUNDARY.md)).

## three.js preview comparison

GIS production rendering was not touched. Inside this repo,
`examples/point-cloud-demo/` already uses three@0.160 `Points`. The lab can
time one WebGL draw of the same synthetic cloud. That is a **different
pipeline** (hardware point sprites vs a storage-buffer min) and is not a
1.5× frame-time claim against GIS. If that timing is skipped, the CPU
reference still stands.

## Recommendation

The interactive 3D million-point demo that productizes this operator (with
WebGL fallback) lives in [`../webgpu-pointcloud-3d/`](../webgpu-pointcloud-3d/).
Keep this directory as a **disposable lab**. Do not request
`atomic-vec2u-min-max` in `npm/webgpu.ts`. Do not put a vis-buffer into GIS
`/tools/point-cloud` or `/tools/3d-viewer`. Revisit only if the engine grows
a software raster / dense splat backend that actually needs a race-free
depth+id write — and then still feature-detect + CPU/WebGL fallback.

Measured host numbers live in [README.md](./README.md). On the implementation
VM (2026-12-16): Chrome 157 + SwiftShader Vulkan **does not** expose
`atomic-vec2u-min-max`; the page stayed up, showed unsupported, and the CPU
fixture (overlap + smaller-id ties) passed in 9–12 ms for N=65,536. GPU
winner-id match was **not run** — the feature was absent, not skipped by a
version check. An optional in-repo `THREE.Points` draw recorded 0.20 ms wall
clock on software GL; that is not a GPU-synced frame time and is **not** a
GIS Toolbox comparison.

## Abandon lines (from the product draft, unchanged)

Stop productizing if common devices lack the feature with no user-visible
gain, if ≤1.5M-point three.js preview shows no stable ≥1.5× benefit, or if
COPC streaming / downsample UX / landing pages remain the better use of
attention. This lab does not argue against those lines.
