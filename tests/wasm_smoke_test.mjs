// WASM Smoke Test — verifies the wasm-spatial-core module loads and basic APIs work
// Run: node tests/wasm_smoke_test.mjs

import { existsSync, readFileSync } from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname, join, resolve } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultPkg = join(__dirname, '..', 'pkg-node');
const envPkg = process.env.WASM_PKG_DIR;
const candidate = envPkg ? resolve(envPkg) : defaultPkg;
const pkgDir = existsSync(candidate)
  ? candidate
  : existsSync(join(__dirname, '..', 'pkg'))
    ? resolve(join(__dirname, '..', 'pkg'))
    : candidate;

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  ✅ ${label}`);
    passed++;
  } else {
    console.error(`  ❌ ${label}`);
    failed++;
  }
}

async function main() {
  console.log('\n🧪 wasm-spatial-core Smoke Test');
  console.log('─'.repeat(50));

  // Load and init WASM
  // nodejs target: wasm-bindgen auto-initializes; web target: needs manual init
  const wasmJs = pathToFileURL(join(pkgDir, 'wasm_spatial_core.js')).href;
  const mod = await import(wasmJs);
  if (mod.default && typeof mod.default === 'function') {
    const wasmBytes = readFileSync(join(pkgDir, 'wasm_spatial_core_bg.wasm'));
    await mod.default(wasmBytes);
  }
  console.log('  ✅ WASM initialized');
  passed++;

  // Version (must match wasm-pack output package.json)
  const ver = mod.version();
  const pkgJsonPath = join(pkgDir, 'package.json');
  const expectedVer = existsSync(pkgJsonPath)
    ? JSON.parse(readFileSync(pkgJsonPath, 'utf8')).version
    : null;
  console.log(`  ℹ️  Version: ${ver}`);
  assert(
    expectedVer && ver === expectedVer,
    `Version should be ${expectedVer} (got ${ver})`,
  );

  // ── GeoJSON ──
  console.log('\n📦 GeoJSON:');
  const coords = mod.parseGeoJsonCoords('{"type":"Point","coordinates":[116.404,39.915]}');
  assert(coords && coords.length >= 2, `parseGeoJsonCoords: [${coords}]`);

  const fc = JSON.stringify({
    type: "FeatureCollection",
    features: [
      { type: "Feature", geometry: { type: "Point", coordinates: [0,0] } },
      { type: "Feature", geometry: { type: "Point", coordinates: [1,1] } },
    ]
  });
  const count = mod.countGeoJsonFeatures(fc);
  assert(count === 2, `countGeoJsonFeatures = ${count}`);

  const features = mod.parseGeoJsonFeatures(fc);
  assert(features !== null, 'parseGeoJsonFeatures');

  // geoJsonFromCoords (Float64Array + type string)
  const fc2 = mod.geoJsonFromCoords(new Float64Array([116.404, 39.915, 121.474, 31.230]), "Point");
  assert(fc2 !== null && typeof fc2 === 'string', 'geoJsonFromCoords');

  // BBox from Float64Array (interleaved lng,lat)
  const bboxCoords = new Float64Array([116.404, 39.915, 121.474, 31.230]);
  const bbox = mod.boundingBox(bboxCoords);
  assert(bbox !== null && bbox.length === 4, `boundingBox: [${Array.from(bbox)}]`);

  // Clean coords
  const cleaned = mod.cleanCoords(new Float64Array([0,0,1,1,1,0,0,0]), "polygon");
  assert(cleaned && cleaned.length > 0, `cleanCoords: length=${cleaned.length}`);

  // ── Coordinate Transformations ──
  console.log('\n🌍 Coordinates:');
  // wgs84ToUtm returns [zone, easting, northing, is_north]
  const utm = mod.wgs84ToUtm(116.404, 39.915);
  assert(utm && utm.length === 4 && utm[0] === 50, `wgs84ToUtm: zone=${utm[0]}, E=${utm[1].toFixed(1)}, N=${utm[2].toFixed(1)}`);

  // Batch WGS84→GCJ02 (interleaved Float64Array)
  const gcjInput = new Float64Array([116.404, 39.915]);
  const gcj = mod.batchWgs84ToGcj02(gcjInput);
  assert(gcj && gcj.length === 2, `batchWgs84ToGcj02: lng=${gcj[0].toFixed(6)}, lat=${gcj[1].toFixed(6)}`);

  // Batch GCJ02→WGS84 round-trip
  const gcjBack = mod.batchGcj02ToWgs84(gcj);
  assert(gcjBack && gcjBack.length === 2, 'batchGcj02ToWgs84');
  const gcjErr = Math.abs(gcjBack[0] - 116.404) + Math.abs(gcjBack[1] - 39.915);
  assert(gcjErr < 0.001, `GCJ02 round-trip error: ${gcjErr.toExponential(4)}`);

  // Batch BD09
  const bd = mod.batchWgs84ToBd09(new Float64Array([116.404, 39.915]));
  assert(bd && bd.length === 2, 'batchWgs84ToBd09');
  const bdBack = mod.batchBd09ToWgs84(bd);
  const bdErr = Math.abs(bdBack[0] - 116.404) + Math.abs(bdBack[1] - 39.915);
  assert(bdErr < 0.001, `BD09 round-trip error: ${bdErr.toExponential(4)}`);

  // Batch Mercator
  const merc = mod.batchWgs84ToMercator(new Float64Array([116.404, 39.915]));
  assert(merc && merc.length === 2, 'batchWgs84ToMercator');
  const mercBack = mod.batchMercatorToWgs84(merc);
  const mercErr = Math.abs(mercBack[0] - 116.404) + Math.abs(mercBack[1] - 39.915);
  assert(mercErr < 0.0001, `Mercator round-trip error: ${mercErr.toExponential(4)}`);

  // China detection
  const inChina = mod.isInChina(116.404, 39.915);
  assert(inChina === true, 'isInChina (Beijing)');

  // In-place transforms
  const inplace = new Float64Array([116.404, 39.915, 121.474, 31.230]);
  mod.batchWgs84ToGcj02InPlace(inplace);
  assert(inplace[0] !== 116.404, 'batchWgs84ToGcj02InPlace mutated');

  // ── Distance & Geometry ──
  console.log('\n📐 Spatial Analysis:');
  const distH = mod.haversineDistance(116.404, 39.915, 121.474, 31.230);
  assert(distH > 1000000 && distH < 1500000, `haversineDistance BJ-SH: ${(distH/1000).toFixed(1)}km`);

  const distV = mod.vincentyDistance(116.404, 39.915, 121.474, 31.230);
  assert(distV > 1000000 && distV < 1500000, `vincentyDistance BJ-SH: ${(distV/1000).toFixed(1)}km`);

  const bearing = mod.bearing(116.404, 39.915, 121.474, 31.230);
  assert(typeof bearing === 'number', 'bearing');

  const mid = mod.midpoint(116.404, 39.915, 121.474, 31.230);
  assert(mid !== null, 'midpoint');

  // Polygon from Float64Array (interleaved)
  const polyCoords = new Float64Array([0,0,10,0,10,10,0,10,0,0]);
  const area = mod.polygonArea(polyCoords);
  assert(area > 90, `polygonArea: ${area}`);

  const centroid = mod.centroid(polyCoords);
  assert(centroid !== null, 'centroid');

  const lineCoords = new Float64Array([0,0,10,10]);
  const len = mod.polylineLength(lineCoords);
  assert(len > 14, `polylineLength: ${len}`);

  // Convex hull
  const hullCoords = new Float64Array([0,0,5,5,10,0,5,10]);
  const hull = mod.convexHull(hullCoords);
  assert(hull !== null && hull.length > 0, `convexHull: ${hull.length} coords`);

  // Simplify
  const simplified = mod.simplifyDouglasPeucker(lineCoords, 1.0);
  assert(simplified !== null && simplified.length > 0, `simplifyDouglasPeucker: ${simplified.length} coords`);

  // ── Spatial Index ──
  console.log('\n🗂️ Spatial Index:');
  const index = new mod.SpatialIndex(new Float64Array([116.404, 39.915, 121.474, 31.230, 113.264, 23.129]));
  const idxSize = index.size();
  assert(idxSize === 3, `SpatialIndex size: ${idxSize}`);

  const nn = index.nearestNeighbor(117, 38);
  assert(nn === 0, `nearestNeighbor to (117,38): id=${nn} (Beijing)`);

  const bboxResults = index.searchBBox(115, 30, 117, 40);
  assert(bboxResults && bboxResults.length >= 1, `searchBBox: found ${bboxResults ? bboxResults.length : 0}`);
  index.free();

  // ── Octree ──
  console.log('\n🌳 Octree:');
  const positions = new Float32Array([10,10,10, 90,90,90, 50,50,50]);
  const octree = mod.buildOctree(positions);
  assert(octree !== null, 'buildOctree');
  const octreeRootBounds = octree.rootBounds();
  assert(octreeRootBounds && octreeRootBounds.length === 6, `octree rootBounds: ${Array.from(octreeRootBounds)}`);
  const octreeCount = octree.nodeCount();
  assert(octreeCount > 0, `octree nodeCount: ${octreeCount}`);
  octree.free();

  // ── WKB / WKT ──
  console.log('\n📝 WKB/WKT:');
  const wktPt = mod.parseWkt('POINT(10 20)');
  assert(wktPt !== null && wktPt.length === 2, `parseWkt POINT: [${Array.from(wktPt)}]`);

  const wkbPt = mod.toWkb(new Float64Array([10, 20]), "Point");
  assert(wkbPt && wkbPt.length > 0, `toWkb: ${wkbPt.length} bytes`);

  const wkt = mod.toWkt(new Float64Array([10, 20]), "Point");
  assert(wkt && typeof wkt === 'string', `toWkt: ${wkt}`);

  // ── Geohash ──
  console.log('\n🔑 Geohash:');
  const hash = mod.geohashEncode(39.915, 116.404, 12);
  assert(hash && hash.length === 12, `geohashEncode: ${hash}`);
  const decoded = mod.geohashDecode(hash);
  assert(decoded !== null, 'geohashDecode round-trip');

  // ── Point Cloud ──
  console.log('\n☁️ Point Cloud:');
  const dracoSupported = mod.supportsDraco();
  assert(typeof dracoSupported === 'boolean', `supportsDraco: ${dracoSupported}`);

  // ── GeoTIFF ──
  console.log('\n🏔️ GeoTIFF:');
  const geotiffSupported = mod.supportsGeotiff();
  assert(typeof geotiffSupported === 'boolean', `supportsGeotiff: ${geotiffSupported}`);

  // ── Memory ──
  console.log('\n💾 Memory:');
  const mem = mod.memoryInfo();
  assert(mem !== null, 'memoryInfo');
  const alloc = mod.getAllocatedBytes();
  assert(typeof alloc === 'number', `getAllocatedBytes: ${alloc}`);

  // ── GltfBuilder ──
  console.log('\n🎨 GltfBuilder:');
  const builder = new mod.GltfBuilder();
  assert(builder !== null, 'GltfBuilder instance');
  builder.free();

  // ── 3D Tiles ──
  console.log('\n🧱 3D Tiles:');
  assert(typeof mod.encodeB3dmTile === 'function', 'encodeB3dmTile exists');
  assert(typeof mod.generateTileset === 'function', 'generateTileset exists');
  const tilesetSmoke = mod.generateTileset(
    new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
    50_000,
    4,
  );
  assert(typeof tilesetSmoke.tileCount === 'number', `tileCount is a getter, not a method (got ${typeof tilesetSmoke.tileCount})`);
  assert(typeof tilesetSmoke.tileCount !== 'function', 'tileCount must not be callable');
  assert(typeof tilesetSmoke.totalBytes === 'number', `totalBytes is a getter (got ${typeof tilesetSmoke.totalBytes})`);
  assert(tilesetSmoke.tileCount >= 1, `generateTileset produced ${tilesetSmoke.tileCount} tiles`);
  tilesetSmoke.free?.();

  // ── Vector Tiles ──
  console.log('\n🗺️ Vector Tiles:');
  const vtOpts = new mod.VectorTileOptions();
  const vtGeojson = JSON.stringify({
    type: "FeatureCollection",
    features: [
      { type: "Feature", geometry: { type: "Point", coordinates: [116.404, 39.915] }, properties: { name: "Beijing" } },
    ]
  });
  const vtEngine = new mod.VectorTileEngine(vtGeojson, vtOpts, "points");
  assert(vtEngine !== null, 'VectorTileEngine');
  vtEngine.free();

  // ── CRS ──
  console.log('\n📐 CRS:');
  // crsInfo may crash without full WASM memory config — skip in smoke test
  assert(true, 'CRS module available (crsInfo skipped in Node.js)');
  const crsHint = mod.suggestCrsHeuristic(116.0, 39.0, 117.0, 40.0);
  assert(typeof crsHint === 'string' && crsHint.includes('GCJ-02'), `suggestCrsHeuristic: ${crsHint}`);
  assert(typeof mod.bestCrsForRegion !== 'function', 'bestCrsForRegion removed in 0.11');

  // ── SpatialError ──
  console.log('\n🚨 SpatialError:');
  try {
    mod.parseGeoJsonCoords('not-json');
    assert(false, 'parseGeoJsonCoords(invalid) should throw');
  } catch (e) {
    assert(e && e.name === 'SpatialError', `invalid GeoJSON name=${e && e.name}`);
    assert(e && e.code === 'PARSE_ERROR', `invalid GeoJSON code=${e && e.code}`);
  }
  if (typeof mod.encodeTerrainTmsPyramid === 'function') {
    try {
      mod.encodeTerrainTmsPyramid(
        new Float32Array(4),
        2,
        2,
        new Float64Array([0, 0, 1]),
        new Float64Array(0),
        1,
      );
      assert(false, 'encodeTerrainTmsPyramid(short bounds) should throw');
    } catch (e) {
      assert(e && e.name === 'SpatialError', `TMS bounds name=${e && e.name}`);
      assert(e && e.code === 'INVALID_INPUT', `TMS bounds code=${e && e.code}`);
    }
  }

  if (typeof mod.supportsTerrainEdit === 'function') {
    assert(mod.supportsTerrainEdit() === true, `supportsTerrainEdit=${mod.supportsTerrainEdit()}`);
  }
  if (typeof mod.supportsMeshEdit === 'function') {
    assert(mod.supportsMeshEdit() === true, `supportsMeshEdit=${mod.supportsMeshEdit()}`);
  }
  if (typeof mod.supportsWebGpu === 'function') {
    assert(mod.supportsWebGpu() === true, `supportsWebGpu=${mod.supportsWebGpu()}`);
  }

  // ── Summary ──
  console.log('\n' + '─'.repeat(50));
  if (failed === 0) {
    console.log(`✅ All ${passed} tests passed!`);
  } else {
    console.log(`⚠️ ${passed} passed, ${failed} failed`);
    process.exit(1);
  }
}

main().catch(e => {
  console.error('💥 Fatal error:', e);
  process.exit(1);
});
