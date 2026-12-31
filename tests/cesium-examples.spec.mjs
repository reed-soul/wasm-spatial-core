// Headless acceptance: the three GitHub Pages Cesium demo surfaces can ingest
// a LAS file (or the hub's Sample LAS) and load the generated 3D Tiles into
// Cesium without the two live-site regressions:
//   1. Cesium.C3DTileset is undefined on Cesium 1.119 (use Cesium3DTileset)
//   2. TilesetResult.tileCount / totalBytes are getters, not methods
//
// LAS fixture: tests/fixtures/sample.las (in-repo). The hub Sample LAS button
// fetches examples/sample-data/demo_terrain.las.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { test, expect } from '@playwright/test';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const SAMPLE_LAS = join(REPO_ROOT, 'tests', 'fixtures', 'sample.las');
const ARTIFACT_DIR = '/opt/cursor/artifacts';

mkdirSync(ARTIFACT_DIR, { recursive: true });

function attachLoggers(page) {
  const pageErrors = [];
  const consoleErrors = [];
  const consoleLines = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
    consoleLines.push(`PAGEERROR ${err.message}`);
  });
  page.on('console', (msg) => {
    const text = msg.text();
    consoleLines.push(`${msg.type().toUpperCase()} ${text}`);
    if (msg.type() === 'error') consoleErrors.push(text);
  });

  return { pageErrors, consoleErrors, consoleLines };
}

function isBenignViewerNoise(text) {
  if (/This application is using Cesium's default ion access token/i.test(text)) {
    return true;
  }
  if (/api\.cesium\.com/i.test(text) && /401|403|Failed to load resource/i.test(text)) {
    return true;
  }
  if (/Failed to load resource: the server responded with a status of 4/i.test(text)) {
    return true;
  }
  if (/WebGL/i.test(text) && /warning/i.test(text)) {
    return true;
  }
  return false;
}

function assertNoDemoRegressions({ pageErrors, consoleErrors }) {
  const fatalPage = pageErrors.filter(
    (t) =>
      /fromUrl|C3DTileset|tileCount is not a function|is not a function/i.test(t) ||
      /TypeError/i.test(t),
  );
  expect(fatalPage, `uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);

  const fatalConsole = consoleErrors.filter((t) => {
    if (isBenignViewerNoise(t)) return false;
    return /fromUrl|C3DTileset|tileCount is not a function/i.test(t);
  });
  expect(
    fatalConsole,
    `console regressions:\n${consoleErrors.join('\n')}`,
  ).toEqual([]);
}

async function assertCesiumApi(page) {
  const api = await page.evaluate(() => ({
    hasCesium: typeof window.Cesium !== 'undefined',
    hasCesium3DTileset:
      typeof window.Cesium?.Cesium3DTileset?.fromUrl === 'function',
    hasC3DTileset: typeof window.Cesium?.C3DTileset !== 'undefined',
  }));
  expect(api.hasCesium, 'Cesium global loaded').toBe(true);
  expect(api.hasCesium3DTileset, 'Cesium.Cesium3DTileset.fromUrl exists').toBe(
    true,
  );
  expect(api.hasC3DTileset, 'Cesium.C3DTileset must not exist on 1.119').toBe(
    false,
  );
}

function writeLog(name, lines) {
  writeFileSync(join(ARTIFACT_DIR, name), lines.join('\n'), 'utf8');
}

test('point-cloud-cesium loads sample LAS as Cesium 3D Tiles', async ({
  page,
}) => {
  const logs = attachLoggers(page);
  await page.goto('/examples/point-cloud-cesium/index.html', {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForFunction(
    () => typeof window.Cesium?.Cesium3DTileset?.fromUrl === 'function',
    {},
    { timeout: 60_000 },
  );
  await assertCesiumApi(page);

  await page.locator('#initCesiumBtn').click();
  await expect(page.locator('#statusValue')).toHaveText(/Cesium ready/i, {
    timeout: 60_000,
  });

  await page.locator('#fileInput').setInputFiles(SAMPLE_LAS);
  await expect(page.locator('#statusValue')).toHaveText(/Tileset loaded/i, {
    timeout: 120_000,
  });
  await page.waitForTimeout(1500);

  const tileCount = await page.locator('#tileCountValue').innerText();
  expect(Number(tileCount), `tile count footer: ${tileCount}`).toBeGreaterThan(
    0,
  );

  const logText = await page.locator('#statusValue').innerText();
  expect(logText).not.toMatch(/fromUrl/i);

  assertNoDemoRegressions(logs);
  await page.screenshot({
    path: join(ARTIFACT_DIR, 'point_cloud_cesium_tiles.png'),
    fullPage: true,
  });
  writeLog('point_cloud_cesium_console.log', logs.consoleLines);
});

test('cesium-workflow loads sample LAS as Cesium 3D Tiles', async ({ page }) => {
  const logs = attachLoggers(page);
  await page.goto('/examples/cesium-workflow/index.html', {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForFunction(
    () =>
      typeof window.Cesium?.Cesium3DTileset?.fromUrl === 'function' &&
      document.getElementById('wasmBadge')?.textContent?.includes('WASM v'),
    {},
    { timeout: 90_000 },
  );
  await assertCesiumApi(page);

  await page.locator('#fileInput').setInputFiles(SAMPLE_LAS);
  await page.waitForFunction(
    () => {
      const log = document.getElementById('logArea')?.innerText || '';
      return (
        log.includes('Cesium3DTileset loaded successfully') ||
        log.includes('falling back to primitives')
      );
    },
    {},
    { timeout: 120_000 },
  );

  const log = await page.locator('#logArea').innerText();
  expect(log, log).toContain('Cesium3DTileset loaded successfully');
  expect(log, log).not.toContain('falling back to primitives');
  expect(log, log).not.toMatch(/fromUrl/i);

  const tiles = await page.locator('#resTiles').innerText();
  expect(Number(tiles), `result tiles: ${tiles}`).toBeGreaterThan(0);
  writeLog('cesium_workflow_ui.log', [
    await page.locator('#logArea').innerText(),
    `resTiles=${tiles}`,
  ]);
  await page.waitForTimeout(1500);

  assertNoDemoRegressions(logs);
  await page.screenshot({
    path: join(ARTIFACT_DIR, 'cesium_workflow_tiles.png'),
    fullPage: true,
  });
  writeLog('cesium_workflow_console.log', logs.consoleLines);
});

test('demo hub Sample LAS uses TilesetResult getters', async ({ page }) => {
  const logs = attachLoggers(page);
  await page.goto('/examples/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () =>
      document.getElementById('initNote')?.innerText?.includes('WASM ready'),
    {},
    { timeout: 120_000 },
  );

  await page.locator('button.tab-btn[data-tab="pointcloud"]').click();
  await page.locator('button', { hasText: 'Sample LAS' }).click();

  await expect(page.locator('#pcResult')).toContainText(
    /LAS: sample-data\/demo_terrain\.las/i,
    { timeout: 120_000 },
  );
  await expect(page.locator('#pcResult')).toContainText(/pnts tiles/i);
  await expect(page.locator('#pcExportResult')).toContainText(/Captured/i);
  await expect(page.locator('#pcExportResult')).not.toContainText(
    /is not a function/i,
  );

  const exportText = await page.locator('#pcExportResult').innerText();
  const captured = exportText.match(/Captured\s+(\d+)/i);
  expect(captured, exportText).toBeTruthy();
  expect(Number(captured[1]), exportText).toBeGreaterThan(0);

  assertNoDemoRegressions(logs);
  await page.screenshot({
    path: join(ARTIFACT_DIR, 'demo_hub_sample_las.png'),
    fullPage: true,
  });
  writeLog('demo_hub_sample_las_console.log', logs.consoleLines);
});

test('demo hub Cesium iframe loads sample LAS as 3D Tiles', async ({
  page,
}) => {
  const logs = attachLoggers(page);
  await page.goto('/examples/index.html', { waitUntil: 'domcontentloaded' });

  const frame = page.frameLocator('iframe[title="Cesium 3D Tiles demo"]');
  await frame.locator('#initCesiumBtn').waitFor({ timeout: 60_000 });

  const iframe = page.frames().find((f) => f.url().includes('point-cloud-cesium'));
  expect(iframe, 'point-cloud-cesium iframe attached').toBeTruthy();
  await iframe.waitForFunction(
    () => typeof window.Cesium?.Cesium3DTileset?.fromUrl === 'function',
    {},
    { timeout: 60_000 },
  );
  const api = await iframe.evaluate(() => ({
    hasCesium3DTileset:
      typeof window.Cesium?.Cesium3DTileset?.fromUrl === 'function',
    hasC3DTileset: typeof window.Cesium?.C3DTileset !== 'undefined',
  }));
  expect(api.hasCesium3DTileset).toBe(true);
  expect(api.hasC3DTileset).toBe(false);

  await frame.locator('#initCesiumBtn').click();
  await expect(frame.locator('#statusValue')).toHaveText(/Cesium ready/i, {
    timeout: 60_000,
  });
  await frame.locator('#fileInput').setInputFiles(SAMPLE_LAS);
  await expect(frame.locator('#statusValue')).toHaveText(/Tileset loaded/i, {
    timeout: 120_000,
  });
  const tileCount = await frame.locator('#tileCountValue').innerText();
  expect(Number(tileCount)).toBeGreaterThan(0);
  await page.waitForTimeout(1500);

  assertNoDemoRegressions(logs);
  await page.screenshot({
    path: join(ARTIFACT_DIR, 'demo_hub_cesium_iframe.png'),
    fullPage: true,
  });
  writeLog('demo_hub_cesium_iframe_console.log', logs.consoleLines);
});
