# WebGPU 3D point-cloud showcase (`atomic-vec2u-min-max`)

Flagship **3D** compute-splat demo for `wasm-spatial-core`. A real perspective
camera projects 0.5–5 million points onto the canvas; each pixel keeps the
closest fragment with WebGPU `atomicStoreMin` on a packed 64-bit
`(depth << 32) | pointId` value.

This is the product-facing 3D page. The 2D operator check stays at
[`../webgpu-atomic64-lab/`](../webgpu-atomic64-lab/). Neither page changes the
npm public API.

## Open locally

Relative imports assume the repo (or `_site/`) layout: this folder next to
`examples/` and `pkg/` at the repository root.

```bash
npm run build:pkg          # needed for LAS/LAZ only
npx http-server . -p 8080 -c-1
# http://127.0.0.1:8080/examples/webgpu-pointcloud-3d/index.html
```

`npm run demo:dev` is the same URL after a WASM build. GitHub Pages uses
`scripts/build-demo-site.sh`, which copies `examples/` and `pkg/` with the same
relative paths (`../../pkg/wasm_spatial_core.js`).

Synthetic urban+terrain clouds **do not need `pkg/`**. If WASM is missing the
page says so and still runs the built-in generator.

Query flags: `?count=500000`, `?renderer=webgl|webgpu|split`, `?autorun=0`,
`?autoorbit=1`.

## What it does

```mermaid
flowchart LR
  src[LAS/LAZ or synthetic 3D cloud] --> cam[Orbit camera MVP]
  cam --> det{"adapter.features.has atomic-vec2u-min-max"}
  det -->|yes| gpu["Compute splat atomicStoreMin"]
  det -->|no| gl["three.js WebGL Points"]
  gpu --> resolve[Resolve winner colour]
  gl --> view[3D canvas]
  resolve --> view
```

1. Runtime feature detection only:
   `adapter.features.has("atomic-vec2u-min-max")`. Never a Chrome version check.
2. Packing: high 32 bits = quantized NDC depth (nearer is smaller), low 32 bits
   = point index. `atomicStoreMin` → closest pixel. Equal depth: smaller id wins
   (same rule as the 2D lab).
3. Colour modes: elevation colormap, source RGB, depth.
4. Head-to-head with three.js `Points` (same CDN as `point-cloud-demo/`,
   three@0.160). Toggle or split; camera pose is shared.
5. If the feature is missing (Safari, Firefox, SwiftShader, older Chrome, or a
   Chrome 157+ GPU that simply does not list the bit): badge
   `atomic-vec2u-min-max: unavailable` and automatic WebGL rendering. The page
   never goes blank.

## Controls

- Drag: orbit · Shift / right-drag: pan · scroll: zoom · `R`: reset
- `Space`: auto-orbit · `1` / `2` / `3`: elevation / RGB / depth
- Drop a local `.las` / `.laz` (parsed by wasm-spatial-core; nothing is uploaded)

## Tests

```bash
node tests/webgpu_pointcloud_3d_test.mjs
npx playwright test tests/webgpu-pointcloud-3d.spec.mjs
```

Playwright always asserts: page load, no uncaught errors, WebGL fallback paints
a non-blank canvas when the GPU feature is absent, camera/preset switching, and
a populated benchmark JSON (`window.__pc3dReport`). GPU `atomicStoreMin` match
is **not** required on machines that do not expose the feature.
