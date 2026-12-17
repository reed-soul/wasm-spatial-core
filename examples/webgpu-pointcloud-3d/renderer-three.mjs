/**
 * three.js WebGL Points renderer with the same OrbitCamera pose as the
 * WebGPU splat. Uses the same CDN three@0.160.0 as examples/point-cloud-demo/.
 */

const IMPORT_TIMEOUT_MS = 12_000;
const BG = 0x0d1117;

const VERT = /* glsl */ `
uniform float uPointSize;
uniform int uMode;
uniform float uElevMin;
uniform float uElevMax;
uniform float uNear;
uniform float uFar;
attribute vec3 color;
varying vec3 vColor;

vec3 colormap(float t_) {
  float t = clamp(t_, 0.0, 1.0);
  if (t < 0.18) {
    float u = t / 0.18;
    return vec3(0.07 + u * 0.08, 0.27 + u * 0.35, 0.47 + u * 0.16);
  }
  if (t < 0.42) {
    float u = (t - 0.18) / 0.24;
    return vec3(0.15 + u * 0.27, 0.51 + u * 0.27, 0.22);
  }
  if (t < 0.68) {
    float u = (t - 0.42) / 0.26;
    return vec3(0.63 + u * 0.20, 0.59 - u * 0.16, 0.27 - u * 0.08);
  }
  if (t < 0.88) {
    float u = (t - 0.68) / 0.20;
    return vec3(0.67 + u * 0.16, 0.61 + u * 0.14, 0.55 + u * 0.16);
  }
  float u = (t - 0.88) / 0.12;
  return vec3(0.86 + u * 0.12, 0.86 + u * 0.12, 0.88 + u * 0.10);
}

void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = uPointSize;
  if (uMode == 0) {
    vColor = color;
  } else if (uMode == 1) {
    float t = (position.z - uElevMin) / max(uElevMax - uElevMin, 1e-5);
    vColor = colormap(t);
  } else {
    float z = -mv.z;
    float t = clamp((z - uNear) / max(uFar - uNear, 1e-5), 0.0, 1.0);
    vColor = colormap(t);
  }
}
`;

const FRAG = /* glsl */ `
varying vec3 vColor;
void main() {
  gl_FragColor = vec4(vColor, 1.0);
}
`;

export class ThreePointsRenderer {
  constructor() {
    this.ok = false;
    this.reason = null;
    this.THREE = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.points = null;
    this.material = null;
    this.geometry = null;
    this.canvas = null;
    this.pointCount = 0;
    this.colorMode = 'elevation';
    this.pointSize = 1;
    this.elevMin = 0;
    this.elevMax = 1;
  }

  static async tryCreate(canvas) {
    const out = new ThreePointsRenderer();
    out.canvas = canvas;
    if (typeof WebGLRenderingContext === 'undefined') {
      out.reason = 'WebGL not present';
      return out;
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
      out.reason = `three.js import failed: ${e && e.message ? e.message : e}`;
      return out;
    }
    out.THREE = THREE;
    try {
      const renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: false,
        alpha: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      renderer.setClearColor(BG, 1);
      renderer.setPixelRatio(1);
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(BG);
      const camera = new THREE.PerspectiveCamera(50, 1, 0.5, 5000);
      camera.up.set(0, 0, 1);
      const material = new THREE.ShaderMaterial({
        uniforms: {
          uPointSize: { value: 1 },
          uMode: { value: 1 },
          uElevMin: { value: 0 },
          uElevMax: { value: 1 },
          uNear: { value: 0.5 },
          uFar: { value: 5000 },
        },
        vertexShader: VERT,
        fragmentShader: FRAG,
      });
      out.renderer = renderer;
      out.scene = scene;
      out.camera = camera;
      out.material = material;
      out.ok = true;
    } catch (e) {
      out.reason = `WebGLRenderer failed: ${e && e.message ? e.message : e}`;
    }
    return out;
  }

  setColorMode(mode) {
    this.colorMode = mode;
    if (this.material) {
      this.material.uniforms.uMode.value =
        mode === 'rgb' ? 0 : mode === 'depth' ? 2 : 1;
    }
  }

  setPointSize(size) {
    this.pointSize = size >= 2 ? 2 : 1;
    if (this.material) this.material.uniforms.uPointSize.value = this.pointSize;
  }

  setCloud(positions, colors, bounds) {
    const THREE = this.THREE;
    if (this.points) {
      this.scene.remove(this.points);
      this.geometry?.dispose();
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute(
      'color',
      new THREE.BufferAttribute(colors, 3, true),
    );
    const center = new THREE.Vector3(bounds.cx, bounds.cy, bounds.cz);
    geometry.boundingSphere = new THREE.Sphere(center, bounds.radius);
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(bounds.minX, bounds.minY, bounds.minZ),
      new THREE.Vector3(bounds.maxX, bounds.maxY, bounds.maxZ),
    );
    const points = new THREE.Points(geometry, this.material);
    points.frustumCulled = false;
    this.scene.add(points);
    this.geometry = geometry;
    this.points = points;
    this.pointCount = (positions.length / 3) | 0;
    this.elevMin = bounds.minZ;
    this.elevMax = bounds.maxZ;
    this.material.uniforms.uElevMin.value = bounds.minZ;
    this.material.uniforms.uElevMax.value = bounds.maxZ;
  }

  resize(width, height) {
    if (!this.renderer) return;
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  applyCamera(orbit) {
    const cam = this.camera;
    const eye = orbit.eye();
    cam.up.set(0, 0, 1);
    cam.fov = (orbit.fovY * 180) / Math.PI;
    cam.near = orbit.near;
    cam.far = orbit.far;
    cam.position.set(eye[0], eye[1], eye[2]);
    cam.lookAt(orbit.target[0], orbit.target[1], orbit.target[2]);
    this.material.uniforms.uNear.value = orbit.near;
    this.material.uniforms.uFar.value = orbit.far;
    cam.updateProjectionMatrix();
  }

  render(orbit) {
    if (!this.ok || !this.points) return;
    this.applyCamera(orbit);
    this.renderer.render(this.scene, this.camera);
  }

  sampleNonBlank() {
    if (!this.renderer) return { nonBlank: false, max: 0, colored: 0 };
    const gl = this.renderer.getContext();
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    if (!w || !h) return { nonBlank: false, max: 0, colored: 0 };
    const samples = [
      [w >> 1, h >> 1],
      [w >> 2, h >> 2],
      [(w * 3) >> 2, h >> 2],
      [w >> 2, (h * 3) >> 2],
      [(w * 3) >> 2, (h * 3) >> 2],
      [(w * 2) / 5 | 0, (h * 2) / 5 | 0],
      [(w * 3) / 5 | 0, (h * 3) / 5 | 0],
    ];
    const pix = new Uint8Array(4);
    let max = 0;
    let colored = 0;
    for (const [x, y] of samples) {
      gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pix);
      const v = pix[0] + pix[1] + pix[2];
      if (v > max) max = v;
      if (v > 90) colored++;
    }
    return { nonBlank: colored > 0, max, colored, samples: samples.length };
  }

  destroy() {
    this.geometry?.dispose();
    this.material?.dispose();
    this.renderer?.dispose();
    this.ok = false;
  }
}
