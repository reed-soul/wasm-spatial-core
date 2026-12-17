# WebGPU `atomic-vec2u-min-max` lab (disposable)

Standalone **compute splat** (proposal §4 option **3b**). Not a triangle
visibility buffer, not Nanite, not a product viewer. The 3D million-point
showcase that uses this operator is
[`../webgpu-pointcloud-3d/`](../webgpu-pointcloud-3d/).

**Delete this directory** (`examples/webgpu-atomic64-lab/`) and the npm public
API is unchanged. No `src/`, `npm/`, or `shaders/` production files are touched.

## Open locally

This lab is JS + WGSL. It does **not** need `pkg/` or `wasm-pack`.

```bash
npx http-server . -p 8080 -c-1
# http://127.0.0.1:8080/examples/webgpu-atomic64-lab/index.html
```

Or `npm run demo:dev` after a WASM build, same URL. `?autorun=0` skips the
automatic run.

## What it verifies

1. Runtime feature detection: `adapter.features.has("atomic-vec2u-min-max")`,
   then `requestDevice({ requiredFeatures: ["atomic-vec2u-min-max"] })` and
   `enable atomic_vec2u_min_max;` in WGSL. **Not** a Chrome version check.
2. Packing: high 32 bits = depth, low 32 bits = point id.
   `atomicStoreMin` → per-bin winner matches a CPU `u64` min.
3. **Tie rule:** if depths are equal, the **smaller point id** wins.
4. If the feature is missing: the page stays visible, shows unsupported, and
   still runs the CPU reference.

Triangle software-raster (proposal 3a) is **not** implemented on purpose.

## Official semantics (verified 2026-12-16)

Source: [What's new in WebGPU (Chrome 157–160)](https://developer.chrome.com/blog/new-in-webgpu-157-160)

- `atomic<vec2u>` is a 64-bit unsigned integer.
- Component 0 = least significant 32 bits; component 1 = most significant 32 bits.
- Only `atomicStoreMin` / `atomicStoreMax`. No return value. No `atomicLoad`.
- Storage address space, `read_write` only. Not workgroup.
- ChromeStatus shipping milestone **157** (Intent to Ship estimated 156). Use
  runtime detection; do not hard-code 157 as the availability check.
- Not all Chrome devices expose the feature. Firefox / Safari: not shipped.

```mermaid
flowchart LR
  pts[Synthetic points] --> cpu[CPU u64 min]
  pts --> det{"adapter.features.has atomic-vec2u-min-max"}
  det -->|yes| gpu["WGSL atomicStoreMin splat"]
  det -->|no| skip[Show unsupported]
  gpu --> cmp[Compare winner ids]
  cpu --> cmp
  skip --> cpu
```

## three.js comparison

GIS Toolbox (`Cimtooldevelopment` `/tools/point-cloud`) is **out of scope**.

This repo already has `examples/point-cloud-demo/` (three@0.160 `Points` +
`WebGLRenderer`). The lab can time **one** `THREE.Points` draw of the same
synthetic cloud via that CDN. That number is **not** a visibility-buffer
equivalent and **not** GIS production preview. If the CDN or WebGL is missing,
the lab records why and still delivers the CPU-reference comparison.

## Comparison table

Filled from real runs of this lab on 2026-12-16. Empty / “not executed”
means that path was not run — numbers are not invented.

| Machine | GPU | Chrome | `atomic-vec2u-min-max` | N | Bins | CPU ms | GPU `atomicStoreMin` | Winner-id match | three.js Points |
|---------|-----|--------|------------------------|---|------|--------|----------------------|-----------------|-----------------|
| Cursor Cloud VM, Linux x86_64, 4 vCPU, 16 GiB, **no `/dev/dri`** | google / swiftshader / SwiftShader Device (Subzero), Vulkan | HeadlessChrome **157.0.0.0** (system `google-chrome` 157.0.8103.50) | **no** (`adapter.features.has` is false; 21 other features listed) | 65,536 | 64×64 · occupied 4,020 · extra overdraw writes 61,516 | **8.90** | not run | n/a (GPU skipped). CPU fixture **4/4 PASS** (overlap + equal-depth smaller-id tie) | not requested in this run |
| Same VM | same SwiftShader | HeadlessChrome **157.0.0.0** | **no** | 65,536 | same | **10.00** | not run | CPU fixture 4/4 PASS | **0.20 ms** wall clock for one `THREE.Points` draw — **unreliable** (too low to be GPU-synced). Not GIS Toolbox. |
| Same VM | same SwiftShader | Playwright Chromium **156.0.8078.4** | **no** | 65,536 | same | **12.00** | not run | CPU fixture 4/4 PASS | 0.20 ms, same caveat |
| Same VM, Playwright spec (config flags, `--use-angle=metal`) | `requestAdapter()` **null** | 156.0.8078.4 | **no** | 65,536 | same | **11.00** | not run | CPU fixture 4/4 PASS · spec **passed** | not requested |

**Not executed:** `atomicStoreMin` on a GPU that exposes `atomic-vec2u-min-max`. This VM has no hardware GPU; SwiftShader Vulkan does not list the feature. A headed Chrome/WebGPU session with a real adapter was not available. Do not treat Chrome 157 as sufficient — detection is `adapter.features.has("atomic-vec2u-min-max")`.

## Tests

```bash
node tests/webgpu_atomic64_cpu_test.mjs
# Playwright (self-skips GPU assertions when the feature is absent):
npx playwright test tests/webgpu-atomic64-lab.spec.mjs
```

## Product note

See [CONCLUSION.md](./CONCLUSION.md) (one page). Short version: this feature is
real and useful for a software splat / vis-buffer, but it does not replace LAS
decode, octree / 3D Tiles, WASM heap, or COPC streaming — and it is not a
reason to change the GIS three.js preview path.
