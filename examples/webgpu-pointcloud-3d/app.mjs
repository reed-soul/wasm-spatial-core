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
} from './math.mjs';
import {
  DEFAULT_COUNT,
  DEFAULT_SEED,
  PRESET_COUNTS,
  generateUrbanTerrainCloud,
} from './generate.mjs';
import { parseLocalPointCloud, tryLoadWasm } from './las.mjs';
import { WebGpuSplatRenderer } from './renderer-webgpu.mjs';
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
  colorMode: 'elevation',
  pointSize: 1,
  autoOrbit: params.get('autoorbit') === '1',
  stats: new FrameStats(120),
  host: collectHostInfo(),
  frames: 0,
  raf: 0,
  lastError: null,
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

function adapterLabel(info) {
  if (!info) return '—';
  return (
    [info.vendor, info.architecture, info.description].filter(Boolean).join(' / ') ||
    '(adapter present, no info)'
  );
}

function desiredViewMode() {
  const q = params.get('renderer');
  if (q === 'webgl' || q === 'webgpu' || q === 'split') return q;
  return state.feature ? 'webgpu' : 'webgl';
}

function applyViewMode(mode) {
  let next = mode;
  if (!state.feature && next === 'webgpu') {
    next = 'webgl';
  }
  state.viewMode = next;
  const stage = $('stage');
  stage.dataset.mode = next;
  $('paneGpu').hidden = next === 'webgl';
  $('paneGl').hidden = next === 'webgpu';
  $('gpuOverlay').hidden = !(next !== 'webgl' && !state.feature);
  for (const btn of document.querySelectorAll('[data-view]')) {
    btn.classList.toggle('active', btn.dataset.view === next);
    if (btn.dataset.view === 'webgpu' || btn.dataset.view === 'split') {
      btn.disabled = false;
    }
  }
  if (!state.feature) {
    $('btnViewGpu').title = `${FEATURE_NAME} unavailable — WebGL fallback`;
  }
  resizePanes();
  publishReport();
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
  if (!$('paneGpu').hidden && state.gpu?.ok) {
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
    return state.feature ? 'split' : 'split-webgl-fallback';
  }
  if (state.viewMode === 'webgpu' && state.feature && state.gpu?.ok) {
    return 'webgpu-atomic64';
  }
  return 'three-webgl';
}

function sampleCanvas() {
  if (state.viewMode !== 'webgpu' && state.three?.ok) return state.three.sampleNonBlank();
  if (state.gpu?.ok) return state.gpu.sampleNonBlank();
  if (state.three?.ok) return state.three.sampleNonBlank();
  return { nonBlank: false, max: 0, colored: 0 };
}

function publishReport() {
  const snap = state.stats.snapshot();
  const canvas = sampleCanvas();
  const gpu = state.gpu?.lastGpu ?? { computeMs: null, resolveMs: null, supported: false };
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
    viewMode: state.viewMode,
    colorMode: state.colorMode,
    pointSize: state.pointSize,
    autoOrbit: state.autoOrbit,
    pointCount: state.cloud?.count ?? 0,
    source: state.cloud?.source ?? state.cloud?.kind ?? null,
    seed: state.cloud?.seed ?? null,
    bounds: state.cloud?.bounds ?? null,
    camera: state.camera.snapshot(),
    host: state.host,
    detect: det,
    adapterInfo: det?.adapterInfo ?? null,
    timestampQuery: {
      supported: !!gpu.supported,
      computeMs: gpu.computeMs ?? null,
      resolveMs: gpu.resolveMs ?? null,
      totalMs: gpu.totalMs ?? null,
      note: gpu.supported
        ? 'GPU pass time from timestamp-query (1-frame delayed). Distinct from wall-clock frame time.'
        : 'timestamp-query not exposed on this adapter; GPU pass time unavailable.',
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
  };
  window.__pc3dReport = report;
  return report;
}

function updateHud() {
  const snap = state.stats.snapshot();
  $('hudFps').textContent = snap.fps ? snap.fps.toFixed(1) : '—';
  $('hudMedian').textContent = snap.frameTimeMs.median
    ? snap.frameTimeMs.median.toFixed(2)
    : '—';
  $('hudP95').textContent = snap.frameTimeMs.p95 ? snap.frameTimeMs.p95.toFixed(2) : '—';
  $('hudPoints').textContent = (state.cloud?.count ?? 0).toLocaleString();
  $('hudRenderer').textContent = activeRendererName();
  const gpu = state.gpu?.lastGpu;
  $('hudGpuPass').textContent =
    gpu?.supported && gpu.totalMs != null ? formatMs(gpu.totalMs) : 'n/a';
  $('hudAdapter').textContent = adapterLabel(state.detect?.adapterInfo);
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
  if ((mode === 'webgpu' || mode === 'split') && state.gpu?.ok) {
    const s = paneSize($('paneGpu'));
    const aspect = s.width / s.height;
    state.gpu.render(
      state.camera.mvp(aspect),
      state.camera.near,
      state.camera.far,
    );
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

function applyCloudToRenderers(cloud) {
  state.cloud = cloud;
  state.camera.fit(cloud.bounds);
  if (state.gpu?.ok) state.gpu.setCloud(cloud.positions, cloud.colors, cloud.bounds);
  if (state.three?.ok) state.three.setCloud(cloud.positions, cloud.colors, cloud.bounds);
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

async function loadSynthetic(count) {
  setBusy(`Generating ${count.toLocaleString()} points…`);
  await new Promise((r) => setTimeout(r, 30));
  const t0 = performance.now();
  const cloud = generateUrbanTerrainCloud(count, DEFAULT_SEED);
  cloud.source = `synthetic urban+terrain (${count.toLocaleString()})`;
  const ms = performance.now() - t0;
  log(`synthetic ${cloud.count.toLocaleString()} points in ${ms.toFixed(0)} ms · seed=${DEFAULT_SEED}`);
  applyCloudToRenderers(cloud);
  setBusy(null);
  return cloud;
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
      'LAS/LAZ needs a local pkg/ build (`npm run build:pkg`). Synthetic clouds work without it.';
  }
  return state.wasm;
}

async function loadFile(file) {
  const wasm = await ensureWasm();
  if (!wasm) {
    showFatal(
      `Cannot parse ${file.name}: WASM pkg is not loaded. ${state.wasmInfo.hint || ''} Synthetic clouds still work.`,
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

  if (state.feature && det.adapterHandle) {
    state.gpu = await WebGpuSplatRenderer.tryCreate(
      $('gpuCanvas'),
      det.adapterHandle,
    );
    if (!state.gpu.ok) {
      log(`WebGPU renderer failed: ${state.gpu.reason}`);
      state.feature = false;
      setBadge($('featureBadge'), 'warn', `${FEATURE_NAME}: device failed`);
    } else {
      log('WebGPU compute-splat renderer ready');
      state.gpu.setColorMode(state.colorMode);
      state.gpu.setPointSize(state.pointSize);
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
  applyColorMode(state.colorMode);
  $('autoOrbit').checked = state.autoOrbit;
  setBadge(
    $('statusBadge'),
    state.feature ? 'yes' : 'warn',
    state.feature ? 'WebGPU splat' : 'WebGL fallback',
  );

  attachOrbitControls($('stage'), state.camera, () => {});
  new ResizeObserver(() => resizePanes()).observe($('stage'));
  window.addEventListener('resize', resizePanes);

  if (!skipAutorun) {
    const count = PRESET_COUNTS.includes(initialCount) ? initialCount : DEFAULT_COUNT;
    await loadSynthetic(params.get('count') ? initialCount : count);
  } else {
    setBusy(null);
    $('hint').hidden = false;
  }

  resizePanes();
  cancelAnimationFrame(state.raf);
  state.raf = requestAnimationFrame(renderFrame);
  setBusy(null);
}

$('countSelect').addEventListener('change', () => {
  loadSynthetic(parseInt($('countSelect').value, 10)).catch(showFatal);
});
$('genBtn').addEventListener('click', () => {
  loadSynthetic(parseInt($('countSelect').value, 10)).catch(showFatal);
});
$('resetBtn').addEventListener('click', () => {
  if (state.cloud) state.camera.fit(state.cloud.bounds);
  publishReport();
});
$('autoOrbit').addEventListener('change', (e) => {
  state.autoOrbit = e.target.checked;
});

for (const btn of document.querySelectorAll('[data-view]')) {
  btn.addEventListener('click', () => applyViewMode(btn.dataset.view));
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
    if (state.cloud) state.camera.fit(state.cloud.bounds);
  } else if (e.key === ' ') {
    e.preventDefault();
    state.autoOrbit = !state.autoOrbit;
    $('autoOrbit').checked = state.autoOrbit;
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
