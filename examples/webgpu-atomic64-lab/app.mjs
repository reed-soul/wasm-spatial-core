import { mountDemoShell } from '../shared/site-shell.mjs';
import {
  FEATURE_NAME,
  TIE_RULE,
  collectHostInfo,
  compareBins,
  cpuSplat,
  detectAtomic64,
  expectedFixtureWinners,
  fixtureWinnersMatch,
  generateSyntheticPoints,
  gpuSplat,
  pointsToXyz,
  unpackU64,
  EMPTY_PACKED,
} from './splat.mjs';
import { timeThreeJsPoints } from './three-preview.mjs';

mountDemoShell({ title: 'WebGPU atomic64 lab' });

const $ = (id) => document.getElementById(id);

function logLine(msg) {
  const el = $('log');
  const t = typeof msg === 'string' ? msg : JSON.stringify(msg);
  el.textContent += (el.textContent ? '\n' : '') + t;
  console.log('[atomic64-lab]', t);
}

function setBadge(el, kind, text) {
  el.className = `badge badge-${kind}`;
  el.textContent = text;
}

function formatMs(ms) {
  if (ms == null || Number.isNaN(ms)) return '—';
  return `${ms.toFixed(2)} ms`;
}

function formatPct(x) {
  return `${(x * 100).toFixed(2)}%`;
}

function hashRgb(id) {
  let h = (id * 2654435761) >>> 0;
  const r = 40 + (h & 0x7f);
  const g = 40 + ((h >>> 8) & 0x7f);
  const b = 40 + ((h >>> 16) & 0x7f);
  return [r, g, b];
}

function drawWinners(canvas, bins, width, height) {
  const ctx = canvas.getContext('2d');
  const scale = Math.max(1, Math.floor(Math.min(canvas.width / width, canvas.height / height)));
  canvas.width = width * scale;
  canvas.height = height * scale;
  const img = ctx.createImageData(canvas.width, canvas.height);
  const data = img.data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const packed = bins[y * width + x];
      const empty = packed === EMPTY_PACKED;
      const { id } = unpackU64(packed);
      const [r, g, b] = empty ? [12, 14, 18] : hashRgb(id);
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const px = (y * scale + sy) * canvas.width + (x * scale + sx);
          const o = px * 4;
          data[o] = r;
          data[o + 1] = g;
          data[o + 2] = b;
          data[o + 3] = 255;
        }
      }
    }
  }
  ctx.putImageData(img, 0, 0);
}

function drawHits(canvas, hits, width, height) {
  const ctx = canvas.getContext('2d');
  const scale = Math.max(1, Math.floor(Math.min(canvas.width / width, canvas.height / height)));
  canvas.width = width * scale;
  canvas.height = height * scale;
  let max = 1;
  for (let i = 0; i < hits.length; i++) if (hits[i] > max) max = hits[i];
  const img = ctx.createImageData(canvas.width, canvas.height);
  const data = img.data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const h = hits[y * width + x];
      const t = h === 0 ? 0 : 0.25 + 0.75 * (h / max);
      const r = Math.round(16 + t * 200);
      const g = Math.round(20 + t * 80);
      const b = Math.round(28 + t * 40);
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const px = (y * scale + sy) * canvas.width + (x * scale + sx);
          const o = px * 4;
          data[o] = r;
          data[o + 1] = g;
          data[o + 2] = b;
          data[o + 3] = 255;
        }
      }
    }
  }
  ctx.putImageData(img, 0, 0);
}

function showError(err) {
  const panel = $('fatal');
  panel.hidden = false;
  panel.textContent = `Lab error (page kept visible): ${err && err.stack ? err.stack : err}`;
}

function serializableDetect(det) {
  const { adapterHandle, ...rest } = det;
  return rest;
}

async function runLab() {
  $('fatal').hidden = true;
  $('log').textContent = '';
  $('runBtn').disabled = true;
  setBadge($('statusBadge'), 'muted', 'running…');

  const pointCount = parseInt($('pointCount').value, 10);
  const width = parseInt($('binWidth').value, 10);
  const height = parseInt($('binHeight').value, 10);
  const includeThree = $('includeThree').checked;

  const host = collectHostInfo();
  logLine(`host chromeVersion=${host.chromeVersion ?? 'n/a'} ua=${host.userAgent}`);
  logLine(`grid ${width}×${height}, N=${pointCount}`);
  logLine(`tie rule: ${TIE_RULE}`);

  const points = generateSyntheticPoints(pointCount, width, height, 1);
  const tCpu = performance.now();
  const cpu = cpuSplat(points, width, height);
  const cpuMs = performance.now() - tCpu;
  const fixture = fixtureWinnersMatch(cpu.bins, width);
  logLine(`CPU splat ${cpuMs.toFixed(2)} ms · occupied=${cpu.occupied} · overdrawWrites=${cpu.overdrawWrites}`);
  logLine(
    fixture.ok
      ? 'CPU fixture winners MATCH (depth min, smaller id on ties)'
      : `CPU fixture MISMATCH ${JSON.stringify(fixture.mismatches)}`,
  );

  drawWinners($('winnerCanvas'), cpu.bins, width, height);
  drawHits($('overdrawCanvas'), cpu.hits, width, height);

  const det = await detectAtomic64();
  logLine(
    `navigator.gpu=${det.hasNavigatorGpu} adapter=${det.adapter} ${FEATURE_NAME}=${det.feature}`,
  );
  if (det.adapterInfo) logLine(`adapterInfo ${JSON.stringify(det.adapterInfo)}`);
  if (det.features.length) logLine(`adapter.features (${det.features.length}): ${det.features.join(', ')}`);
  if (det.reason) logLine(`detect: ${det.reason}`);

  const swift =
    det.adapterInfo?.architecture === 'swiftshader' ||
    /swiftshader/i.test(det.adapterInfo?.description ?? '');
  if (swift && !det.feature) {
    logLine(
      'Note: SwiftShader / software Vulkan typically does not expose atomic-vec2u-min-max. This is a valid unsupported path, not a Chrome-version miss.',
    );
  }

  if (!det.hasNavigatorGpu) {
    setBadge($('featureBadge'), 'no', 'WebGPU missing');
  } else if (!det.adapter) {
    setBadge($('featureBadge'), 'no', 'no GPU adapter');
  } else if (!det.feature) {
    setBadge($('featureBadge'), 'no', `${FEATURE_NAME}: no`);
  } else {
    setBadge($('featureBadge'), 'yes', `${FEATURE_NAME}: yes`);
  }

  let gpu = {
    ran: false,
    ok: null,
    gpuMs: null,
    correctness: null,
    match: null,
    mismatch: null,
    occupied: null,
    error: null,
    mismatches: [],
  };

  if (det.feature && det.adapterHandle) {
    try {
      logLine(`requestDevice({ requiredFeatures: ["${FEATURE_NAME}"] })`);
      const splat = await gpuSplat(det.adapterHandle, points, width, height);
      const cmp = compareBins(cpu.bins, splat.gpuLoHi, width, height);
      gpu = {
        ran: true,
        ok: cmp.ok,
        gpuMs: splat.gpuMs,
        correctness: cmp.correctness,
        match: cmp.match,
        mismatch: cmp.mismatch,
        occupied: cmp.occupied,
        emptyBoth: cmp.emptyBoth,
        mismatches: cmp.mismatches,
        error: null,
      };
      logLine(
        `GPU splat ${splat.gpuMs.toFixed(2)} ms · winner-id match ${cmp.match}/${cmp.occupied} (${formatPct(cmp.correctness)})`,
      );
      if (!cmp.ok) logLine(`GPU mismatches: ${JSON.stringify(cmp.mismatches)}`);
      else logLine('GPU results MATCH the CPU reference');
    } catch (e) {
      gpu.error = e && e.message ? e.message : String(e);
      logLine(`GPU path failed: ${gpu.error}`);
      showError(e);
    }
  } else {
    logLine('GPU atomic64 branch skipped — CPU reference still ran (no blank page).');
  }

  let three = { skipped: true, reason: 'not requested' };
  if (includeThree) {
    logLine('timing in-repo three.js Points preview (optional)…');
    three = await timeThreeJsPoints(pointsToXyz(points), { width: 512, height: 512 });
    if (three.skipped) logLine(`three.js skipped: ${three.reason}`);
    else logLine(`three.js Points ${three.ms.toFixed(2)} ms · ${three.three}`);
  }

  const comparison = {
    machine: host.platform,
    gpu: det.adapterInfo
      ? [det.adapterInfo.vendor, det.adapterInfo.architecture, det.adapterInfo.description]
          .filter(Boolean)
          .join(' / ') || '(adapter present, no info)'
      : '—',
    chromeVersion: host.chromeVersion,
    feature: det.feature,
    pointCount: points.length,
    bins: `${width}×${height}`,
    occupiedBins: cpu.occupied,
    overdrawWrites: cpu.overdrawWrites,
    cpuMs,
    gpuMs: gpu.gpuMs,
    winnerIdCorrectness: gpu.ran ? gpu.correctness : null,
    fixtureOk: fixture.ok,
    threeMs: three.skipped ? null : three.ms,
    threeNote: three.skipped ? three.reason : three.note,
  };

  renderTable(comparison, fixture, gpu, det);
  renderFixture(cpu.bins, width);

  if (gpu.ran && gpu.ok && fixture.ok) {
    setBadge($('statusBadge'), 'yes', 'GPU matches CPU');
  } else if (gpu.ran && gpu.ok === false) {
    setBadge($('statusBadge'), 'no', 'GPU/CPU mismatch');
  } else if (fixture.ok) {
    setBadge($('statusBadge'), 'warn', 'unsupported · CPU fallback ok');
  } else {
    setBadge($('statusBadge'), 'no', 'CPU fixture failed');
  }

  const report = {
    host,
    detect: serializableDetect(det),
    comparison,
    fixture,
    gpu: { ...gpu, mismatches: gpu.mismatches },
    three,
    tieRule: TIE_RULE,
    featureName: FEATURE_NAME,
  };
  window.__labResult = report;
  $('jsonOut').textContent = JSON.stringify(report, null, 2);
  $('runBtn').disabled = false;
  return report;
}

function renderTable(c, fixture, gpu, det) {
  $('compareBody').innerHTML = `
    <tr><th>Machine</th><td>${escapeHtml(c.machine ?? '—')}</td></tr>
    <tr><th>GPU</th><td>${escapeHtml(c.gpu)}</td></tr>
    <tr><th>Chrome version (display only)</th><td>${escapeHtml(c.chromeVersion ?? 'n/a')} — availability is <code>adapter.features.has("${FEATURE_NAME}")</code>, not this number</td></tr>
    <tr><th>Feature</th><td>${det.feature ? 'yes' : 'no'}${det.reason ? ` · ${escapeHtml(det.reason)}` : ''}</td></tr>
    <tr><th>Point count N</th><td>${c.pointCount.toLocaleString()}</td></tr>
    <tr><th>Bins</th><td>${c.bins} · occupied ${c.occupiedBins.toLocaleString()} · extra overdraw writes ${c.overdrawWrites.toLocaleString()}</td></tr>
    <tr><th>CPU reference</th><td>${formatMs(c.cpuMs)} · fixture ${fixture.ok ? 'PASS' : 'FAIL'}</td></tr>
    <tr><th>GPU atomic64</th><td>${
      gpu.ran
        ? `${formatMs(gpu.gpuMs)} · winner-id match ${gpu.match}/${gpu.occupied} (${formatPct(gpu.correctness)})`
        : 'not run (unsupported or no adapter)'
    }</td></tr>
    <tr><th>three.js Points (optional)</th><td>${
      c.threeMs == null ? escapeHtml(c.threeNote ?? 'skipped') : `${formatMs(c.threeMs)} · ${escapeHtml(c.threeNote)}`
    }</td></tr>
  `;
}

function renderFixture(bins, width) {
  const rows = expectedFixtureWinners()
    .map((exp) => {
      const got = unpackU64(bins[exp.y * width + exp.x]);
      const ok = got.id === exp.id && got.depth === exp.depth;
      return `<tr class="${ok ? 'ok' : 'bad'}"><td>(${exp.x},${exp.y})</td><td>${exp.depth}</td><td>${exp.id}</td><td>${got.depth}</td><td>${got.id}</td><td>${ok ? 'PASS' : 'FAIL'}</td></tr>`;
    })
    .join('');
  $('fixtureBody').innerHTML = rows;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

$('runBtn').addEventListener('click', () => {
  runLab().catch((e) => {
    showError(e);
    logLine(String(e));
    window.__labError = String(e && e.message ? e.message : e);
    $('runBtn').disabled = false;
    setBadge($('statusBadge'), 'no', 'error');
  });
});

$('copyBtn').addEventListener('click', async () => {
  const text = $('jsonOut').textContent;
  try {
    await navigator.clipboard.writeText(text);
    $('copyBtn').textContent = 'Copied';
    setTimeout(() => {
      $('copyBtn').textContent = 'Copy JSON';
    }, 1200);
  } catch {
    $('copyBtn').textContent = 'Copy failed';
  }
});

window.addEventListener('error', (ev) => {
  showError(ev.error || ev.message);
});
window.addEventListener('unhandledrejection', (ev) => {
  showError(ev.reason);
});

const params = new URLSearchParams(location.search);
if (params.get('autorun') !== '0') {
  runLab().catch((e) => {
    showError(e);
    logLine(String(e));
    window.__labError = String(e && e.message ? e.message : e);
    window.__labResult = window.__labResult || { error: String(e) };
    $('runBtn').disabled = false;
    setBadge($('statusBadge'), 'no', 'error');
  });
}
