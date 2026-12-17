# WebGPU 3D point-cloud showcase (`atomic-vec2u-min-max`)

Flagship **3D** compute-splat demo for `wasm-spatial-core`. A real perspective
camera projects 0.5–20 million points onto the canvas; each pixel keeps the
closest fragment with WebGPU `atomicStoreMin` on a packed 64-bit
`(depth << 32) | pointId` value.

Default hero scene: Smithsonian Open Access **CC0** scan of
[*Triceratops horridus* Marsh, 1889](https://3d.si.edu/object/3d/triceratops-horridus-marsh-1889:d8c623be-4ebc-11ea-b77f-2e728ce88125)
(USNM PAL500000, NMNH Paleobiology). The repo ships a ~1.5&nbsp;MB quantized
mesh (`assets/triceratops.qpc.gz`); 500K–20M points are deterministic
surface samples of that scan (not a duplicated sprite). Synthetic urban+terrain
and local `.las` / `.laz` drop (zero upload, wasm-spatial-core) remain available.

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

Built-in hero / synthetic clouds **do not need `pkg/`**. If WASM is missing the
page says so and still runs those presets.

Query flags: `?count=500000`, `?scene=hero|synthetic`,
`?renderer=webgl|webgpu|split`, `?pack=u32`, `?autorun=0`, `?autoorbit=1`,
`?hud=0`, `?color=rgb|elevation|depth`.

## What it does

```mermaid
flowchart LR
  src[CC0 scan / LAS/LAZ / synthetic] --> cam[Orbit camera MVP]
  cam --> mode{renderer}
  mode -->|atomic64| gpu["Compute splat atomicStoreMin vec2u"]
  mode -->|32-bit 16+16| gpu32["atomicMin u32 depth16+id16"]
  mode -->|WebGL| gl["three.js WebGL Points"]
  gpu --> resolve[Resolve winner colour]
  gpu32 --> resolve32[Resolve truncated id]
  gl --> view[3D canvas + HUD]
  resolve --> view
  resolve32 --> view
```

1. Runtime feature detection only:
   `adapter.features.has("atomic-vec2u-min-max")`. Never a Chrome version check.
2. Packing (atomic64): high 32 bits = quantized NDC depth (nearer is smaller),
   low 32 bits = point index. `atomicStoreMin` → closest pixel. Equal depth:
   smaller id wins (same rule as the 2D lab).
3. Comparison mode **WebGPU 32-bit (16+16)**: 16-bit depth in the high half and
   a truncated 16-bit id in the low half of one `atomic<u32>`. Resolve shows ID
   wrap / colour corruption and 16-bit depth z-fighting — the reason 64-bit
   `atomic-vec2u-min-max` exists.
4. Colour modes: elevation colormap, source RGB, depth.
5. Head-to-head with three.js `Points` (same CDN as `point-cloud-demo/`,
   three@0.160). Toggle or split; camera pose is shared. 10M / 20M presets are
   the stress-test contrast (WebGPU stays smooth; WebGL drops frames).
6. If WebGPU or the 64-bit feature is missing: badge and automatic WebGL
   rendering. The 32-bit splat still runs when a GPU device exists without
   `atomic-vec2u-min-max`. The page never goes blank.
7. `requestDevice` asks for `adapter.limits.maxStorageBufferBindingSize` and
   `maxBufferSize`. 10M/20M use a 2D compute dispatch (`wgX <= 65535`). If the
   adapter cannot bind 16 bytes × N points, the count is clamped and the HUD
   explains why.
8. In-viewport HUD (toggle `H`): renderer badge, point count, live FPS / frame
   ms, stacked `timestamp-query` bar for compute splat + resolve. While
   three.js WebGL is the active renderer the pass bar is hidden and the HUD
   shows `GPU pass: n/a (WebGL)` so previous WebGPU timings cannot linger.
9. Default camera: compact scans (Smithsonian hero / small LAS) fit a 3/4
   pose so the subject fills ~55–65% of a 960×708 viewport; city-scale
   synthetic clouds keep the wider `radius × 2.15` framing. `R` restores
   that fit.

## Attribution

See [`assets/ATTRIBUTION.txt`](./assets/ATTRIBUTION.txt).

- **Work:** *Triceratops horridus* Marsh, 1889 (USNM PAL500000)
- **Credit:** Smithsonian Institution, National Museum of Natural History,
  Paleobiology
- **License:** CC0 1.0 / public domain (Smithsonian Open Access)
- **Source:** [3d.si.edu object page](https://3d.si.edu/object/3d/triceratops-horridus-marsh-1889:d8c623be-4ebc-11ea-b77f-2e728ce88125)
- **Derived file:** `assets/triceratops.qpc.gz` — quantized vertices, sampled
  albedo, and triangle indices from the Smithsonian low-resolution CC0 GLB.
  The derived file does not change the license.

## Controls

- Drag: orbit · Shift / right-drag: pan · scroll: zoom · `R`: reset
- `Space`: auto-orbit flythrough · `H`: HUD · `1` / `2` / `3`: elevation / RGB / depth
- Drop a local `.las` / `.laz` (parsed by wasm-spatial-core; nothing is uploaded)

## Tests

```bash
node tests/webgpu_pointcloud_3d_test.mjs
npx playwright test tests/webgpu-pointcloud-3d.spec.mjs
```

Playwright always asserts: page load, no uncaught errors, WebGL fallback paints
a non-blank canvas when the GPU feature is absent, camera/preset switching,
32-bit packing toggle, HUD, 10M/20M options, Smithsonian CC0 attribution, and
a populated benchmark JSON (`window.__pc3dReport`). GPU `atomicStoreMin` match
is **not** required on machines that do not expose the feature.
