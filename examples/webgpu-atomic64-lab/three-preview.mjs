/**
 * Optional in-repo three.js Points timing.
 *
 * Uses the same CDN three@0.160.0 import map as examples/point-cloud-demo/.
 * This is NOT GIS Toolbox (terrio + PointCloudViewer) and is not a like-for-like
 * comparison with the compute splat (WebGL sprite raster vs storage-buffer min).
 * Skip quietly if the CDN or WebGL is unavailable — the CPU reference is the
 * correctness gate.
 */

const IMPORT_TIMEOUT_MS = 8000;

export async function timeThreeJsPoints(xyz, opts = {}) {
  const width = opts.width ?? 512;
  const height = opts.height ?? 512;
  if (typeof document === 'undefined') {
    return { skipped: true, reason: 'not a browser' };
  }
  if (typeof WebGLRenderingContext === 'undefined') {
    return { skipped: true, reason: 'WebGL not present' };
  }

  let THREE;
  try {
    THREE = await Promise.race([
      import('three'),
      new Promise((_, reject) => {
        setTimeout(
          () => reject(new Error(`three.js import timed out after ${IMPORT_TIMEOUT_MS}ms`)),
          IMPORT_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (e) {
    return {
      skipped: true,
      reason: `three.js import failed (${e && e.message ? e.message : e}). Lab uses the same jsDelivr three@0.160.0 as examples/point-cloud-demo.`,
    };
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      powerPreference: 'high-performance',
    });
  } catch (e) {
    return {
      skipped: true,
      reason: `WebGLRenderer failed: ${e && e.message ? e.message : e}`,
    };
  }

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 10_000);
  camera.position.set(32, 32, 80);
  camera.lookAt(0, 0, 0);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(xyz, 3));
  const material = new THREE.PointsMaterial({
    size: 2,
    sizeAttenuation: false,
    color: 0x58a6ff,
  });
  const points = new THREE.Points(geometry, material);
  scene.add(points);

  renderer.setSize(width, height, false);
  renderer.render(scene, camera);
  const gl = renderer.getContext();
  const t0 = performance.now();
  renderer.render(scene, camera);
  if (gl && typeof gl.finish === 'function') gl.finish();
  const ms = performance.now() - t0;

  geometry.dispose();
  material.dispose();
  renderer.dispose();

  const unreliable = ms < 1;
  return {
    skipped: false,
    ms,
    pointCount: xyz.length / 3,
    renderer: 'THREE.Points + WebGLRenderer',
    three: 'three@0.160.0 (same CDN as examples/point-cloud-demo)',
    unreliable,
    note: unreliable
      ? `Wall clock ${ms.toFixed(2)} ms is too low to be a GPU-synced frame time (software GL / skipped finish). Not a GIS Toolbox comparison and not a 1.5× claim.`
      : 'One WebGL draw of the synthetic cloud. Not GIS Toolbox, not a visibility-buffer equivalent, not a frame-time of the interactive viewer.',
  };
}
