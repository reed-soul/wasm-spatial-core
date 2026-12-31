# wasm-spatial-core

> Browser-side point cloud & terrain preprocessing — ingest, edit geometry, emit 3D Tiles / glTF. Zero server, zero upload. CRS: WGS84, Web Mercator, UTM, China offsets (not arbitrary EPSG).

[![npm](https://img.shields.io/npm/v/wasm-spatial-core)](https://www.npmjs.com/package/wasm-spatial-core)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

> **See it in production:** [GIS Toolbox](https://gis.taoliapp.com/) uses `wasm-spatial-core` for zero-upload, in-browser 3D & GIS processing (GLB optimization, terrain, coordinates, and format tools).

## What you get from `npm install`

The published package is a **prebuilt WASM binary** compiled with
`point-cloud` + `geotiff` + `laz-support` + `mesh-ingest` + `terrain-edit` +
`mesh-edit` + `webgpu`:

| Included | Requires custom build |
|----------|----------------------|
| LAS / LAZ / COPC | E57 (`e57-support`) |
| Octree + 3D Tiles (pnts) | Multi-thread (COOP/COEP) |
| GeoTIFF → quantized-mesh | |
| Terrain deformation | |
| Spatial IR + GLB ingest | |
| Mesh QEM / clip / OBB split | |
| WebGPU layout + CPU fallback | |
| Coordinates, GeoJSON, MVT | |

**Formats:** **12+** in the default npm build · **15+** with optional format features (E57, …).

Check at runtime: `supportsLaz()`, `supportsGeotiff()`, `lazStatus()`,
`supportsTerrainEdit()`, `supportsMeshEdit()`, `supportsWebGpu()`.

Full matrix: [Feature flags in the repo README](../README.md#feature-flags).

## 🚀 Quick Start

```bash
npm install wasm-spatial-core
```

```typescript
import { loadSpatialCore } from "wasm-spatial-core";

const core = await loadSpatialCore();

// Coordinate conversion
const wgs84 = new Float64Array([116.404, 39.915, 121.474, 31.230]);
const gcj02 = core.batchWgs84ToGcj02(wgs84);

// GeoJSON parsing
const coords = core.parseGeoJsonCoords(geojsonStr);
```

## ☁️ Point Cloud → 3D Tiles

**Drag a LAS file into the browser, get a Cesium-ready 3D Tiles tileset** — no server needed.

> **LAZ / COPC:** not included in the default npm binary. Build with
> `--features laz-support` or check `supportsLaz()` before calling
> `parsePointCloudAuto` on compressed files.

```typescript
import { loadSpatialCore } from "wasm-spatial-core";

const core = await loadSpatialCore();

// 1. Parse point cloud (LAS — default npm build)
const lasBuffer = await fetch("scan.las").then(r => r.arrayBuffer());
const points = core.parseLasPoints(new Uint8Array(lasBuffer));

// 2. Decimate if needed (voxel grid → uniform density)
const decimated = core.decimateVoxelGrid(
  points.positions,
  points.colors,
  1.0  // 1-meter grid
);

// 3. Build spatial index (octree)
const octree = core.buildOctree(decimated.positions, 50000, 10);

// 4. Generate 3D Tiles tileset
const tileset = core.generateTileset(
  decimated.positions,
  50000,           // max points per tile
  10,              // max tree depth
  decimated.colors
);

// 5. Use with Cesium
console.log(tileset.tilesetJson());       // tileset.json
console.log(tileset.tileCount);          // number of .pnts tiles (getter)
const tile0 = tileset.tile(0);           // Uint8Array of first tile
const bounds0 = tileset.tileBounds(0);  // Float64Array [minX..maxZ]

// 6. LOD: get visible tiles for current camera
const fov = Math.PI / 3; // 60° vertical FOV
const visible = core.getVisibleTiles(
  decimated.positions,
  camera.x, camera.y, camera.z,
  fov, 1920, 1080
);
// → Uint32Array of node indices to load
```

## 📋 API Reference

### Coordinate Projection

| Function | Description |
|----------|-------------|
| `batchWgs84ToGcj02(coords)` | WGS-84 → GCJ-02 |
| `batchGcj02ToWgs84(coords)` | GCJ-02 → WGS-84 |
| `batchWgs84ToBd09(coords)` | WGS-84 → BD-09 |
| `batchBd09ToWgs84(coords)` | BD-09 → WGS-84 |
| `batchWgs84ToMercator(coords)` | WGS-84 → EPSG:3857 |
| `batchMercatorToWgs84(coords)` | EPSG:3857 → WGS-84 |
| `batchWgs84ToGcj02Mercator(coords)` | WGS-84 → GCJ-02 → Mercator |
| `*InPlace` variants | Zero-copy in-place for all above |
| `wgs84ToUtm(lng, lat)` | WGS-84 → UTM |
| `utmToWgs84(zone, e, n, isN)` | UTM → WGS-84 |

### GeoJSON

| Function | Description |
|----------|-------------|
| `parseGeoJsonCoords(input)` | Extract coordinates → Float64Array |
| `countGeoJsonFeatures(input)` | Count features |
| `parseGeoJsonStream(input, size, cb)` | Chunked parser (full JSON parse, batched coord output) |
| `parseGeoJsonLazy(input)` | One-feature-at-a-time iterator (input string required) |
| `geoJsonFromCoords(coords, type)` | Generate GeoJSON |
| `filterGeoJsonByProperty(input, k, v)` | Filter features |
| `filterGeoJsonByBBox(input, ...)` | Spatial filter |

### Point Cloud (LAS — default npm)

| Function | Description |
|----------|-------------|
| `parseLasHeader(bytes)` | Parse LAS header |
| `parseLasPoints(bytes)` | Parse all points |
| `parseLasPointsLocal(bytes)` | Uncompressed LAS formats 0–3. Return Float64 origin and Float32 local XYZ offsets. |
| `parseLasPointsWithProgress(bytes, cb)` | Parse with progress |
| `parsePointCloudAuto(bytes)` | Auto-detect format (LAZ/COPC only with `laz-support` build) |
| `decimateVoxelGrid(pos, col, size)` | Voxel decimation |
| `decimateRandom(pos, col, count)` | Random sampling |
| `colorizeByHeight(pos, minZ, maxZ)` | Height-based coloring |
| `estimateNormals(pos, k)` | kNN normal estimation |

### Point Cloud — LAZ / COPC (custom build only)

| Function | Description |
|----------|-------------|
| `new PointCloudStreamer(url)` | Create streamer |
| `.parseHeader()` | Parse header |
| `.readPoints(offset, count)` | Read points by offset |
| `.readRegion(min, max)` | Spatial range read |
| `computeRegionByteRange(...)` | Compute byte range |
| `supportsLaz()` | `false` in default npm; `true` with `laz-support` |
| `lazStatus()` | Runtime LAZ capability string |

### Octree

| Function | Description |
|----------|-------------|
| `buildOctree(positions, maxPts?, maxDepth?)` | Build spatial octree |
| `Octree` | Octree class |
| `.nodeCount()` / `.depth()` / `.totalPoints()` | Tree stats |
| `.rootBounds()` / `.nodeBounds(i)` | Bounding boxes |
| `.leafCount()` | Number of leaf nodes |
| `octreeMemoryUsage(n, internal, pts)` | Memory estimate |

### 3D Tiles (pnts)

| Function | Description |
|----------|-------------|
| `encodePntsTile(pos, cx, cy, cz, colors?)` | Encode pnts binary |
| `generateTileset(pos, maxPts?, maxDepth?, colors?)` | Full tileset |
| `TilesetResult` | Tileset class |
| `.tilesetJson()` / `.tileCount` / `.tile(i)` | Access tiles |
| `.tileBounds(i)` / `.tileUri(i)` | Tile metadata |

### LOD

| Function | Description |
|----------|-------------|
| `computeScreenSpaceError(geoErr, dist, fov, h)` | SSE in pixels |
| `getVisibleTiles(pos, cam, fov, w, h, ...)` | Visible tile indices |

### Spatial Analysis

| Function | Description |
|----------|-------------|
| `haversineDistance(lng1, lat1, lng2, lat2)` | Great-circle distance |
| `bearing()` / `destination()` / `midpoint()` | Geodesic |
| `bufferPoint()` / `bufferLineString()` | Buffer geometry |
| `polygonArea()` / `polylineLength()` | Measurements |
| `simplifyDouglasPeucker(coords, tol)` | Line simplification |
| `polygonIntersection()` / `polygonUnion()` | Boolean ops |

### Cesium Integration

| Function | Description |
|----------|-------------|
| `batchWgs84ToCartesian3(coords)` | WGS84 → ECEF |
| `generateCesiumGeometry(geojson, h)` | Triangulate → mesh |
| `generate3DTile(geojson, h)` | Build b3dm tile |

### Memory

| Function | Description |
|----------|-------------|
| `memoryInfo()` | WASM memory → MemoryInfo |
| `getAllocatedBytes()` | Peak allocation |
| `setInputSizeLimit(bytes)` | Set max input size |

## 🖥️ Node.js Batch Processing

Server-side pipelines via the `nodejs` WASM target — no browser or COOP/COEP headers required.

```typescript
import { loadSpatialCoreNode, batchPointCloudToTileset } from "wasm-spatial-core/node";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const core = await loadSpatialCoreNode();
const las = readFileSync("scan.las");
const result = await batchPointCloudToTileset(core, las);

mkdirSync("output/tiles", { recursive: true });
writeFileSync("output/tileset.json", result.tilesetJson);
result.tiles.forEach((data, i) => {
  writeFileSync(join("output/tiles", result.tileUris[i]), data);
});
```

Build the Node.js WASM package: `npm run build:wasm:node` (outputs to `npm/pkg-node/`).

## 🌐 Live Demo

[https://reed-soul.github.io/wasm-spatial-core/examples/index.html](https://reed-soul.github.io/wasm-spatial-core/examples/index.html)

## 📄 License

MIT © 2026 Zhiqi Weilai

### Large coordinates and textured simplification

For rendering LAS with large projected coordinates, use the local frame and keep
its origin with the mesh. The first point defines the origin. Add it back in
double precision for world coordinates. Rounding depends on distance from that
origin, so partition very wide areas before rendering. The legacy
`parseLasPoints` API still returns absolute Float32 positions.

```js
const cloud = core.parseLasPointsLocal(bytes)
try {
  const origin = cloud.origin
  const xyz = cloud.positions
  const world = Float64Array.from(xyz, (v, i) => origin[i % 3] + v)
} finally {
  cloud.free()
}
```

For a static GLB containing one triangle primitive, the WASM workflow
`parseGlb → simplifyMeshQem → result.mesh.toGlb()` carries embedded textures,
material references, Float32 TEXCOORD_0 and normals. QEM interpolates vertex
attributes and does not recompress images. Materials on multi-primitive,
animated, skinned or morph-target models and external image files are outside
this workflow. Tangents are not exported. A renderer may regenerate them for
normal mapping. The Rust geometry-only MeshChunk contains no image resources.

### Browser GLB optimization

After WASM initialization, run this in a dedicated worker with OffscreenCanvas
and createImageBitmap. Inputs and outputs are Uint8Array objects.

```js
const result = await core.optimizeGlb(bytes, { maxTextureSize: 1024 })
console.log(result.bytes.byteLength, result.resized)
```

The default ratio of 1 preserves geometry. Set `ratio: 0.6` to request 60% of
triangles per primitive. Boundary and UV protection may retain more. Compare
the render before distributing a simplified asset. The returned
`removedTangents` counts primitives whose tangent attributes need regeneration.
Embedded JPEG and PNG textures keep their format. JPEG quality defaults to 0.9.
Downsizing normal or packed data maps can change shading.

This separate SDK path preserves material assignments across primitives and
meshes, shared nodes and node transform animation. It requires one embedded
buffer, triangle primitives and dense accessors. Skins, morph targets, external
images and extensions are unsupported. QEM requires float POSITION and accepts
float NORMAL and TEXCOORD_0. AbortSignal is checked between operations, not
inside a running WASM call. The full input and output must fit in memory.
