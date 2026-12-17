import { mountDemoShell } from '../shared/site-shell.mjs';
import {
  FEATURE_NAME,
  TIE_RULE,
  WORKGROUP_SIZE,
  collectHostInfo,
  detectAtomic64,
} from '../webgpu-atomic64-lab/splat.mjs';
import {
  DEFAULT_MAX_WORKGROUPS_PER_DIM,
  FrameStats,
  OrbitCamera,
  attachOrbitControls,
  computeDispatch2D,
  gpuTimingForView,
} from './math.mjs';
import {
  DEFAULT_COUNT,
  DEFAULT_SEED,
  PRESET_COUNTS,
  generateUrbanTerrainCloud,
} from './generate.mjs';
import { HERO_META, loadHeroCloud } from './hero.mjs';
import { parseLocalPointCloud, tryLoadWasm } from './las.mjs';
import {
  WebGpuSplatRenderer,
  maxPointsForStorageLimit,
} from './renderer-webgpu.mjs';
import { ThreePointsRenderer } from './renderer-three.mjs';

mountDemoShell({ title: 'WebGPU 3D point cloud' });

const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);
const requestedCount = parseInt(params.get('count') || String(DEFAULT_COUNT), 10);
const initialCount = PRESET_COUNTS.includes(requestedCount)
  ? requestedCount
  : requestedCount > 0
    ? requestedCount
    : DEFAULT_COUNT;
const skipAutorun = params.get('autorun') === '0';
const initialScene = params.get('scene') === 'synthetic' ? 'synthetic' : 'hero';
const initialPack = params.get('pack') === 'u32' ? 'u32' : 'atomic64';
const initialColor =
  params.get('color') === 'elevation' ||
  params.get('color') === 'rgb' ||
  params.get('color') === 'depth'
    ? params.get('color')
    : initialScene === 'hero'
      ? 'rgb'
      : 'elevation';

const PACK_LABEL = {
  atomic64: 'WebGPU atomic64',
  u32: 'WebGPU 32-bit (16+16)',
  webgl: 'three.js WebGL',
};

const state = {
  wasm: null,
  wasmInfo: { loaded: false, message: 'not attempted' },
  detect: null,
  feature: false,
  gpu: null,
  three: null,
  cloud: null,
  camera: new OrbitCamera(),
  viewMode: 'webgpu',
  gpuPacking: initialPack,
  scene: initialScene,
  colorMode: initialColor,
  pointSize: 1,
  autoOrbit: params.get('autoorbit') === '1',
  hudVisible: params.get('hud') !== '0',
  stats: new FrameStats(120),
  host: collectHostInfo(),
  frames: 0,
  raf: 0,
  lastError: null,
  clampNote: null,
};

window.__pc3dReady = false;
window.__pc3dError = null;
window.__pc3dReport = null;

function setBadge(el, kind, text) {
  el.className = `badge badge-${kind}`;
  el.textContent = text;
}

function log(msg) {
  const el = $('log');
  const line = typeof msg === 'string' ? msg : JSON.stringify(msg);
  el.textContent += (el.textContent ? '\n' : '') + line;
  console.log('[pc3d]', line);
}

function showFatal(err) {
  const panel = $('fatal');
  panel.hidden = false;
  panel.textContent = String(err && err.stack ? err.stack : err);
  state.lastError = String(err && err.message ? err.message : err);
  window.__pc3dError = state.lastError;
}

function hideFatal() {
  $('fatal').hidden = true;
}

function formatMs(ms) {
  if (ms == null || Number.isNaN(ms)) return '—';
  return `${Number(ms).toFixed(2)} ms`;
}

function formatPts(n) {
  const c = Number(n) || 0;
  if (c >= 1_000_000) {
    const m = c / 1_000_000;
    return `${m >= 10 || Number.isInteger(m) ? m.toFixed(1) : m.toFixed(2)}M pts`;
  }
  if (c >= 1_000) return `${Math.round(c / 100) / 10}K pts`.replace(/\.0K/, 'K');
  return `${c} pts`;
}

function adapterLabel(info) {
  if (!info) return '—';
  return (
    [info.vendor, info.architecture, info.description].filter(Boolean).join(' / ') ||
    '(adapter present, no info)'
  );
}

function gpuReady() {
  return !!(state.gpu && state.gpu.ok);
}

function queryParams() {
  return new URLSearchParams(location.search);
}

function desiredViewMode() {
  const q = queryParams().get('renderer');
  if (q === 'webgl' || q === 'webgpu' || q === 'split') return q;
  if (state.feature) return 'webgpu';
  return 'webgl';
}

function packingLabel() {
  if (state.viewMode === 'webgl' || (state.viewMode !== 'split' && !gpuReady())) {
    return PACK_LABEL.webgl;
  }
  if (state.gpuPacking === 'u32') return PACK_LABEL.u32;
  if (state.feature && state.gpu?.hasAtomic64) return PACK_LABEL.atomic64;
  if (gpuReady()) return PACK_LABEL.u32;
  return PACK_LABEL.webgl;
}

function applyGpuPacking(pack, { syncView = true } = {}) {
  const next = pack === 'u32' ? 'u32' : 'atomic64';
  state.gpuPacking = next;
  if (gpuReady()) state.gpu.setPacking(next);
  if (syncView && state.viewMode === 'webgl' && gpuReady()) {
    applyViewMode('webgpu');
    return;
  }
  updateRendererButtons();
  updateGpuOverlay();
  updatePaneLabels();
  publishReport();
}

function updateRendererButtons() {
  for (const btn of document.querySelectorAll('[data-view]')) {
    const view = btn.dataset.view;
    const pack = btn.dataset.pack;
    let active = false;
    if (view === 'split') active = state.viewMode === 'split';
    else if (view === 'webgl') active = state.viewMode === 'webgl';
    else if (view === 'webgpu') {
      const packMatch = pack === 'u32' ? state.gpuPacking === 'u32' : state.gpuPacking !== 'u32';
      active = (state.viewMode === 'webgpu' || state.viewMode === 'split') && packMatch;
    }
    btn.classList.toggle('active', active);
    if (view === 'webgpu' && pack === 'u32') {
      btn.disabled = !gpuReady();
      btn.title = gpuReady() ? '' : 'WebGPU device unavailable';
    } else if (view === 'webgpu') {
      btn.disabled = !state.feature;
      btn.title = state.feature
        ? ''
        : `${FEATURE_NAME} unavailable — use 32-bit (16+16) or WebGL`;
    }
  }
}

function updatePaneLabels() {
  const gpuLabel = $('gpuPaneLabel');
  if (gpuLabel) gpuLabel.textContent = packingLabel() === PACK_LABEL.webgl
    ? PACK_LABEL.atomic64
    : packingLabel();
}

function updateGpuOverlay() {
  const overlay = $('gpuOverlay');
  const gpuPaneOn = state.viewMode !== 'webgl';
  if (!gpuPaneOn) {
    overlay.hidden = true;
    return;
  }
  if (!gpuReady()) {
    overlay.hidden = false;
    overlay.innerHTML = `<div>
      <strong>WebGPU unavailable</strong><br />
      This adapter did not create a GPU device.
      The 3D scene is rendered with three.js WebGL Points.
    </div>`;
    return;
  }
  if (state.gpuPacking === 'atomic64' && !state.feature) {
    overlay.hidden = false;
    overlay.innerHTML = `<div>
      <strong>atomic-vec2u-min-max: unavailable</strong><br />
      This adapter did not expose the feature.
      Switch to <em>WebGPU 32-bit (16+16)</em> or three.js WebGL Points.
    </div>`;
    return;
  }
  overlay.hidden = true;
}

function applyViewMode(mode) {
  let next = mode;
  if (next === 'webgpu' && !gpuReady()) next = 'webgl';
  if (next === 'split' && !gpuReady()) next = 'webgl';
  state.viewMode = next;
  if (next === 'webgl' && state.gpu?.lastGpu) {
    state.gpu.lastGpu = {
      ...state.gpu.lastGpu,
      computeMs: null,
      resolveMs: null,
      totalMs: null,
    };
  }
  const stage = $('stage');
  stage.dataset.mode = next;
  $('paneGpu').hidden = next === 'webgl';
  $('paneGl').hidden = next === 'webgpu';
  updateGpuOverlay();
  updateRendererButtons();
  updatePaneLabels();
  resizePanes();
  updateHud();
}

function paneSize(pane) {
  const rect = pane.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  return {
    width: Math.max(64, Math.round(rect.width * dpr)),
    height: Math.max(64, Math.round(rect.height * dpr)),
    cssWidth: rect.width,
    cssHeight: rect.height,
    dpr,
  };
}

function resizePanes() {
  if (!$('paneGpu').hidden && gpuReady()) {
    const s = paneSize($('paneGpu'));
    state.gpu.resize(s.width, s.height);
  }
  if (!$('paneGl').hidden && state.three?.ok) {
    const s = paneSize($('paneGl'));
    state.three.resize(s.width, s.height);
  }
}

function activeRendererName() {
  if (state.viewMode === 'split') {
    return gpuReady()
      ? state.gpuPacking === 'u32'
        ? 'split-u32'
        : 'split'
      : 'split-webgl-fallback';
  }
  if (state.viewMode === 'webgpu' && gpuReady()) {
    if (state.gpuPacking === 'u32' || !state.feature) return 'webgpu-u32-16-16';
    return 'webgpu-atomic64';
  }
  return 'three-webgl';
}

function sampleCanvas() {
  if (state.viewMode !== 'webgpu' && state.three?.ok) return state.three.sampleNonBlank();
  if (gpuReady()) return state.gpu.sampleNonBlank();
  if (state.three?.ok) return state.three.sampleNonBlank();
  return { nonBlank: false, max: 0, colored: 0 };
}

function publishReport() {
  const snap = state.stats.snapshot();
  const canvas = sampleCanvas();
  const gpu = gpuTimingForView(
    state.viewMode,
    state.gpu?.lastGpu ?? { computeMs: null, resolveMs: null, supported: false },
  );
  const det = state.detect
    ? {
        hasNavigatorGpu: state.detect.hasNavigatorGpu,
        adapter: state.detect.adapter,
        feature: state.detect.feature,
        reason: state.detect.reason,
        adapterInfo: state.detect.adapterInfo,
        features: state.detect.features,
      }
    : null;
  const pane = !$('paneGl').hidden ? paneSize($('paneGl')) : paneSize($('paneGpu'));
  const report = {
    ready: window.__pc3dReady,
    featureName: FEATURE_NAME,
    feature: state.feature,
    fallback: !state.feature,
    reason: state.detect?.reason ?? null,
    renderer: activeRendererName(),
    rendererLabel: packingLabel(),
    viewMode: state.viewMode,
    gpuPacking: state.gpuPacking,
    scene: state.scene,
    colorMode: state.colorMode,
    pointSize: state.pointSize,
    autoOrbit: state.autoOrbit,
    hudVisible: state.hudVisible,
    pointCount: state.cloud?.count ?? 0,
    source: state.cloud?.source ?? state.cloud?.kind ?? null,
    license: state.cloud?.license ?? null,
    sourceUrl: state.cloud?.sourceUrl ?? null,
    seed: state.cloud?.seed ?? null,
    bounds: state.cloud?.bounds ?? null,
    camera: state.camera.snapshot(),
    host: state.host,
    detect: det,
    adapterInfo: det?.adapterInfo ?? null,
    deviceLimits: state.gpu?.deviceLimits ?? null,
    maxPointCapacity: state.gpu?.maxPointCapacity ?? null,
    clampedFrom: state.gpu?.clampedFrom ?? null,
    clampNote: state.clampNote,
    timestampQuery: {
      supported: !!gpu.supported,
      visible: gpu.visible === true,
      computeMs: gpu.computeMs ?? null,
      resolveMs: gpu.resolveMs ?? null,
      totalMs: gpu.totalMs ?? null,
      label: gpu.label,
      note: gpu.note,
    },
    dispatch: state.gpu?.lastDispatch ?? computeDispatch2D(
      state.cloud?.count ?? 0,
      WORKGROUP_SIZE,
      state.gpu?.maxWorkgroupsPerDim ?? DEFAULT_MAX_WORKGROUPS_PER_DIM,
    ),
    fps: snap.fps,
    frameTimeMs: snap.frameTimeMs,
    viewport: {
      width: pane.width,
      height: pane.height,
      dpr: pane.dpr,
      mode: state.viewMode,
    },
    canvas,
    wasm: state.wasmInfo,
    tieRule: TIE_RULE,
    error: state.lastError,
    hero: HERO_META,
  };
  window.__pc3dReport = report;
  return report;
}

function updateLiveHud(snap, gpu) {
  const hud = $('liveHud');
  if (!hud) return;
  hud.hidden = !state.hudVisible;
  $('liveHudBadge').textContent = packingLabel();
  $('liveHudBadge').dataset.kind =
    state.viewMode === 'webgl' || !gpuReady()
      ? 'webgl'
      : state.gpuPacking === 'u32'
        ? 'u32'
        : 'atomic64';
  $('liveHudPts').textContent = formatPts(state.cloud?.count ?? 0);
  $('liveHudFps').textContent = snap.fps ? `${snap.fps.toFixed(1)} FPS` : '— FPS';
  const frameMs = snap.frameTimeMs.last || snap.frameTimeMs.median;
  $('liveHudFrame').textContent = frameMs ? `${frameMs.toFixed(2)} ms` : '— ms';
  const pass = gpuTimingForView(state.viewMode, gpu);
  const webglPass = $('liveHudWebglPass');
  const bar = $('liveHudPass');
  if (webglPass) webglPass.hidden = state.viewMode !== 'webgl';
  if (bar) bar.hidden = state.viewMode === 'webgl';
  if (state.viewMode === 'webgl') {
    $('liveHudSplatMs').textContent = 'n/a';
    $('liveHudResolveMs').textContent = 'n/a';
    $('liveHudGpuTotal').textContent = 'n/a (WebGL)';
    $('liveHudSplat').style.width = '0%';
    $('liveHudResolve').style.width = '0%';
    return;
  }
  const compute = pass.computeMs;
  const resolve = pass.resolveMs;
  const total = pass.totalMs;
  const live = pass.visible;
  $('liveHudSplatMs').textContent = live ? formatMs(compute) : 'n/a';
  $('liveHudResolveMs').textContent = live ? formatMs(resolve) : 'n/a';
  $('liveHudGpuTotal').textContent = live ? formatMs(total) : 'n/a';
  const scale = 16.667;
  const splatPct = live ? Math.min(100, (Math.max(0, compute) / scale) * 100) : 0;
  const resolvePct = live
    ? Math.min(Math.max(0, 100 - splatPct), (Math.max(0, resolve) / scale) * 100)
    : 0;
  $('liveHudSplat').style.width = `${splatPct}%`;
  $('liveHudResolve').style.width = `${resolvePct}%`;
}

function updateHud() {
  const snap = state.stats.snapshot();
  $('hudFps').textContent = snap.fps ? snap.fps.toFixed(1) : '—';
  $('hudMedian').textContent = snap.frameTimeMs.median
    ? snap.frameTimeMs.median.toFixed(2)
    : '—';
  $('hudP95').textContent = snap.frameTimeMs.p95 ? snap.frameTimeMs.p95.toFixed(2) : '—';
  $('hudPoints').textContent = (state.cloud?.count ?? 0).toLocaleString();
  $('hudRenderer').textContent = packingLabel();
  const gpu = state.gpu?.lastGpu;
  const pass = gpuTimingForView(state.viewMode, gpu);
  $('hudGpuPass').textContent = pass.label;
  $('hudAdapter').textContent = adapterLabel(state.detect?.adapterInfo);
  updateLiveHud(snap, gpu);
  const report = publishReport();
  if (state.frames % 32 === 0) {
    $('jsonOut').textContent = JSON.stringify(report, null, 2);
  }
}

function renderFrame(now) {
  state.raf = requestAnimationFrame(renderFrame);
  if (!state.cloud) return;
  if (state.autoOrbit) {
    state.camera.autoOrbit(Math.min(0.05, (now - (state._lastNow || now)) / 1000));
  }
  state._lastNow = now;
  const mode = state.viewMode;
  if ((mode === 'webgpu' || mode === 'split') && gpuReady()) {
    const skipAtomic = state.gpuPacking === 'atomic64' && !state.feature;
    if (!skipAtomic) {
      const s = paneSize($('paneGpu'));
      state.gpu.render(
        state.camera.mvp(s.width / s.height),
        state.camera.near,
        state.camera.far,
      );
    }
  }
  if ((mode === 'webgl' || mode === 'split') && state.three?.ok) {
    state.three.render(state.camera);
  }
  state.stats.push(now);
  state.frames++;
  if (state.frames % 8 === 0) updateHud();
  if (state.frames === 20 && !window.__pc3dReady) {
    window.__pc3dReady = true;
    const report = publishReport();
    $('jsonOut').textContent = JSON.stringify(report, null, 2);
  }
}

function paneAspect() {
  const pane = !$('paneGl').hidden ? $('paneGl') : $('paneGpu');
  const s = paneSize(pane);
  return s.cssWidth > 0 && s.cssHeight > 0 ? s.cssWidth / s.cssHeight : 960 / 708;
}

function applyCloudToRenderers(cloud) {
  state.cloud = cloud;
  state.camera.fit(cloud.bounds, paneAspect());
  if (gpuReady()) state.gpu.setCloud(cloud.positions, cloud.colors, cloud.bounds);
  if (state.three?.ok) state.three.setCloud(cloud.positions, cloud.colors, cloud.bounds);
  if (state.gpu?.clampedFrom) {
    state.clampNote =
      `Clamped ${state.gpu.clampedFrom.toLocaleString()} → ${state.gpu.pointCount.toLocaleString()} points ` +
      `(adapter maxStorageBufferBindingSize / 16 B).`;
    log(state.clampNote);
    cloud.count = state.gpu.pointCount;
  }
  $('statSource').textContent = cloud.source || cloud.kind;
  $('statCount').textContent = cloud.count.toLocaleString();
  const b = cloud.bounds;
  $('statBounds').textContent =
    `${b.minX.toFixed(1)}…${b.maxX.toFixed(1)}  ${b.minY.toFixed(1)}…${b.maxY.toFixed(1)}  z ${b.minZ.toFixed(1)}…${b.maxZ.toFixed(1)}`;
  $('hint').hidden = true;
  state.frames = 0;
  state.stats = new FrameStats(120);
  publishReport();
}

function setBusy(text) {
  const el = $('busy');
  if (!text) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  $('busyText').textContent = text;
}

function adapterPointCap() {
  if (gpuReady() && state.gpu.maxPointCapacity > 0) return state.gpu.maxPointCapacity;
  if (state.detect?.adapterHandle?.limits) {
    return maxPointsForStorageLimit(
      state.detect.adapterHandle.limits.maxStorageBufferBindingSize,
    );
  }
  return null;
}

function resolveCount(wanted) {
  const cap = adapterPointCap();
  if (Number.isFinite(cap) && cap > 0 && wanted > cap) {
    state.clampNote =
      `This adapter’s maxStorageBufferBindingSize allows ${cap.toLocaleString()} points ` +
      `(16 bytes/point). ${wanted.toLocaleString()} was clamped.`;
    log(state.clampNote);
    const note = $('limitNote');
    if (note) {
      note.hidden = false;
      note.textContent = state.clampNote;
    }
    return cap;
  }
  state.clampNote = null;
  const note = $('limitNote');
  if (note) {
    note.hidden = true;
    note.textContent = '';
  }
  return wanted;
}

async function loadSynthetic(count) {
  const n = resolveCount(count);
  setBusy(`Generating ${n.toLocaleString()} synthetic points…`);
  await new Promise((r) => setTimeout(r, 30));
  const t0 = performance.now();
  const cloud = generateUrbanTerrainCloud(n, DEFAULT_SEED);
  cloud.source = `synthetic urban+terrain (${n.toLocaleString()})`;
  const ms = performance.now() - t0;
  log(`synthetic ${cloud.count.toLocaleString()} points in ${ms.toFixed(0)} ms · seed=${DEFAULT_SEED}`);
  applyCloudToRenderers(cloud);
  setBusy(null);
  return cloud;
}

async function loadHero(count) {
  const n = resolveCount(count);
  setBusy(`Sampling ${n.toLocaleString()} points on the Smithsonian Triceratops scan…`);
  await new Promise((r) => setTimeout(r, 30));
  const t0 = performance.now();
  const cloud = await loadHeroCloud(n, DEFAULT_SEED);
  const ms = performance.now() - t0;
  log(
    `hero ${cloud.count.toLocaleString()} pts in ${ms.toFixed(0)} ms · ${HERO_META.credit} · ${HERO_META.license}`,
  );
  applyCloudToRenderers(cloud);
  setBusy(null);
  return cloud;
}

async function loadCurrentScene(count) {
  state.scene = $('sceneSelect')?.value === 'synthetic' ? 'synthetic' : 'hero';
  if (state.scene === 'synthetic') return loadSynthetic(count);
  return loadHero(count);
}

async function ensureWasm() {
  if (state.wasm) return state.wasm;
  setBusy('Loading wasm-spatial-core pkg/…');
  const wasm = await tryLoadWasm();
  state.wasmInfo = wasm.ok
    ? { loaded: true, message: `loaded ${wasm.url}`, url: wasm.url }
    : { loaded: false, message: wasm.error, hint: wasm.hint, url: wasm.url };
  state.wasm = wasm.ok ? wasm.wasm : null;
  if (wasm.ok) {
    log(`WASM ready (${wasm.url})`);
    $('wasmBadge').textContent = 'WASM: ready';
    $('wasmBadge').className = 'badge badge-yes';
  } else {
    log(`WASM unavailable: ${wasm.error}`);
    log(wasm.hint);
    $('wasmBadge').textContent = 'WASM: missing pkg/';
    $('wasmBadge').className = 'badge badge-warn';
    $('dropHint').textContent =
      'LAS/LAZ needs a local pkg/ build (`npm run build:pkg`). Built-in clouds work without it.';
  }
  return state.wasm;
}

async function loadFile(file) {
  const wasm = await ensureWasm();
  if (!wasm) {
    showFatal(
      `Cannot parse ${file.name}: WASM pkg is not loaded. ${state.wasmInfo.hint || ''} Built-in clouds still work.`,
    );
    setBusy(null);
    return;
  }
  hideFatal();
  setBusy(`Parsing ${file.name}…`);
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const cloud = await parseLocalPointCloud(
      state.wasm,
      bytes,
      file.name,
      (done, total, kind) => {
        $('busyText').textContent = `Parsing ${kind} ${done.toLocaleString()} / ${total.toLocaleString()}`;
      },
    );
    log(`parsed ${file.name}: ${cloud.count.toLocaleString()} points (${cloud.kind})`);
    state.scene = 'file';
    applyCloudToRenderers(cloud);
  } catch (e) {
    showFatal(e);
    log(`parse failed: ${e && e.message ? e.message : e}`);
  } finally {
    setBusy(null);
  }
}

function applyColorMode(mode) {
  state.colorMode = mode;
  state.gpu?.setColorMode(mode);
  state.three?.setColorMode(mode);
  for (const btn of document.querySelectorAll('[data-color]')) {
    btn.classList.toggle('active', btn.dataset.color === mode);
  }
  publishReport();
}

function applyPointSize(size) {
  state.pointSize = size >= 2 ? 2 : 1;
  state.gpu?.setPointSize(state.pointSize);
  state.three?.setPointSize(state.pointSize);
  $('pointSize').value = String(state.pointSize);
}

function applyHudVisible(on) {
  state.hudVisible = !!on;
  $('liveHud').hidden = !state.hudVisible;
  const box = $('hudToggle');
  if (box) box.checked = state.hudVisible;
  publishReport();
}

function applyAutoOrbit(on) {
  state.autoOrbit = !!on;
  $('autoOrbit').checked = state.autoOrbit;
  if (state.autoOrbit && state.cloud) {
    state.camera.fitYaw = state.camera.fitYaw ?? state.camera.yaw;
    state.camera.fitPitch = state.camera.fitPitch ?? state.camera.pitch;
    state.camera.fitDistance = state.camera.fitDistance ?? state.camera.distance;
  }
  publishReport();
}

async function init() {
  $('countSelect').value = String(
    PRESET_COUNTS.includes(initialCount) ? initialCount : 1_000_000,
  );
  if (!PRESET_COUNTS.includes(initialCount) && initialCount > 0) {
    const opt = document.createElement('option');
    opt.value = String(initialCount);
    opt.textContent = `${initialCount.toLocaleString()} (url)`;
    $('countSelect').appendChild(opt);
    $('countSelect').value = String(initialCount);
  }
  $('sceneSelect').value = initialScene;
  $('hudToggle').checked = state.hudVisible;
  applyHudVisible(state.hudVisible);

  setBadge($('featureBadge'), 'muted', `${FEATURE_NAME}: detecting…`);
  setBusy('Starting WebGPU / WebGL…');
  state.wasmInfo = {
    loaded: false,
    message: 'WASM loads on demand when a LAS/LAZ file is opened',
  };
  $('wasmBadge').textContent = 'WASM: on demand';
  $('wasmBadge').className = 'badge badge-muted';

  const det = await detectAtomic64();
  state.detect = det;
  state.feature = det.feature === true;
  log(
    `navigator.gpu=${det.hasNavigatorGpu} adapter=${det.adapter} ${FEATURE_NAME}=${det.feature}`,
  );
  if (det.adapterInfo) log(`adapterInfo ${JSON.stringify(det.adapterInfo)}`);
  if (det.features?.length) {
    log(`adapter.features (${det.features.length}): ${det.features.join(', ')}`);
  }
  if (det.reason) log(`detect: ${det.reason}`);
  $('hudAdapter').textContent = adapterLabel(det.adapterInfo);

  if (!det.hasNavigatorGpu) setBadge($('featureBadge'), 'no', 'WebGPU missing');
  else if (!det.adapter) setBadge($('featureBadge'), 'no', 'no GPU adapter');
  else if (!det.feature) setBadge($('featureBadge'), 'no', `${FEATURE_NAME}: unavailable`);
  else setBadge($('featureBadge'), 'yes', `${FEATURE_NAME}: supported`);

  if (det.adapterHandle) {
    state.gpu = await WebGpuSplatRenderer.tryCreate(
      $('gpuCanvas'),
      det.adapterHandle,
    );
    if (!state.gpu.ok) {
      log(`WebGPU renderer failed: ${state.gpu.reason}`);
      setBadge($('featureBadge'), 'warn', 'WebGPU: device failed');
    } else {
      log(
        `WebGPU renderer ready · atomic64=${state.gpu.hasAtomic64} · maxPoints=${state.gpu.maxPointCapacity.toLocaleString()} · ` +
          `maxStorage=${state.gpu.deviceLimits.maxStorageBufferBindingSize}`,
      );
      state.feature = state.gpu.hasAtomic64 === true;
      state.gpu.setColorMode(state.colorMode);
      state.gpu.setPointSize(state.pointSize);
      const wantPack = initialPack === 'u32' || !state.feature ? 'u32' : 'atomic64';
      state.gpu.setPacking(wantPack);
      state.gpuPacking = state.gpu.packing;
    }
  }

  state.three = await ThreePointsRenderer.tryCreate($('glCanvas'));
  if (!state.three.ok) {
    showFatal(`WebGL fallback failed: ${state.three.reason}`);
  } else {
    log('three.js WebGL Points renderer ready');
    state.three.setColorMode(state.colorMode);
    state.three.setPointSize(state.pointSize);
  }

  applyViewMode(desiredViewMode());
  applyGpuPacking(state.gpuPacking, { syncView: false });
  applyColorMode(state.colorMode);
  $('autoOrbit').checked = state.autoOrbit;
  setBadge(
    $('statusBadge'),
    state.feature ? 'yes' : gpuReady() ? 'warn' : 'warn',
    state.feature ? 'WebGPU splat' : gpuReady() ? 'WebGPU 32-bit' : 'WebGL fallback',
  );

  attachOrbitControls($('stage'), state.camera, () => {});
  new ResizeObserver(() => resizePanes()).observe($('stage'));
  window.addEventListener('resize', resizePanes);

  if (!skipAutorun) {
    const count = PRESET_COUNTS.includes(initialCount) ? initialCount : DEFAULT_COUNT;
    await loadCurrentScene(queryParams().get('count') ? initialCount : count);
  } else {
    setBusy(null);
    $('hint').hidden = false;
  }

  applyViewMode(desiredViewMode());
  applyGpuPacking(
    queryParams().get('pack') === 'u32' || !state.feature ? 'u32' : state.gpuPacking,
    { syncView: false },
  );
  applyColorMode(state.colorMode);

  resizePanes();
  if (state.cloud) state.camera.fit(state.cloud.bounds, paneAspect());
  cancelAnimationFrame(state.raf);
  state.raf = requestAnimationFrame(renderFrame);
  setBusy(null);
}

$('countSelect').addEventListener('change', () => {
  loadCurrentScene(parseInt($('countSelect').value, 10)).catch(showFatal);
});
$('sceneSelect').addEventListener('change', () => {
  loadCurrentScene(parseInt($('countSelect').value, 10)).catch(showFatal);
});
$('genBtn').addEventListener('click', () => {
  loadCurrentScene(parseInt($('countSelect').value, 10)).catch(showFatal);
});
$('resetBtn').addEventListener('click', () => {
  if (state.cloud) state.camera.fit(state.cloud.bounds, paneAspect());
  publishReport();
});
$('autoOrbit').addEventListener('change', (e) => {
  applyAutoOrbit(e.target.checked);
});
$('hudToggle').addEventListener('change', (e) => {
  applyHudVisible(e.target.checked);
});

for (const btn of document.querySelectorAll('[data-view]')) {
  btn.addEventListener('click', () => {
    const view = btn.dataset.view;
    const pack = btn.dataset.pack;
    if (view === 'webgpu' && pack === 'u32') {
      applyGpuPacking('u32');
      applyViewMode(state.viewMode === 'split' ? 'split' : 'webgpu');
      return;
    }
    if (view === 'webgpu') {
      applyGpuPacking('atomic64', { syncView: false });
      applyViewMode('webgpu');
      return;
    }
    applyViewMode(view);
  });
}
for (const btn of document.querySelectorAll('[data-color]')) {
  btn.addEventListener('click', () => applyColorMode(btn.dataset.color));
}
$('pointSize').addEventListener('change', (e) => {
  applyPointSize(parseInt(e.target.value, 10));
});

$('fileInput').addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  if (f) loadFile(f);
});
$('dropZone').addEventListener('click', () => $('fileInput').click());
$('dropZone').addEventListener('dragover', (e) => {
  e.preventDefault();
  $('dropZone').classList.add('drag-over');
});
$('dropZone').addEventListener('dragleave', () => {
  $('dropZone').classList.remove('drag-over');
});
$('dropZone').addEventListener('drop', (e) => {
  e.preventDefault();
  $('dropZone').classList.remove('drag-over');
  const f = e.dataTransfer.files?.[0];
  if (f) loadFile(f);
});

$('copyBtn').addEventListener('click', async () => {
  const report = publishReport();
  $('jsonOut').textContent = JSON.stringify(report, null, 2);
  try {
    await navigator.clipboard.writeText($('jsonOut').textContent);
    $('copyBtn').textContent = 'Copied';
    setTimeout(() => {
      $('copyBtn').textContent = 'Copy Benchmark JSON';
    }, 1200);
  } catch {
    $('copyBtn').textContent = 'Copy failed';
  }
});

window.addEventListener('keydown', (e) => {
  if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (e.key === 'r' || e.key === 'R') {
    if (state.cloud) state.camera.fit(state.cloud.bounds, paneAspect());
  } else if (e.key === ' ') {
    e.preventDefault();
    applyAutoOrbit(!state.autoOrbit);
  } else if (e.key === 'h' || e.key === 'H') {
    applyHudVisible(!state.hudVisible);
  } else if (e.key === '1') applyColorMode('elevation');
  else if (e.key === '2') applyColorMode('rgb');
  else if (e.key === '3') applyColorMode('depth');
});

window.addEventListener('error', (ev) => showFatal(ev.error || ev.message));
window.addEventListener('unhandledrejection', (ev) => showFatal(ev.reason));

init().catch((e) => {
  showFatal(e);
  window.__pc3dReady = true;
  publishReport();
});
