// Flagship 3D WebGPU point-cloud showcase.
// Always asserts: page is not blank, no uncaught errors, WebGL fallback
// paints a non-blank canvas when atomic-vec2u-min-max is absent, camera /
// colour presets work, benchmark JSON is populated.
// GPU splat is used only when adapter.features.has("atomic-vec2u-min-max").

import { test, expect } from '@playwright/test';

const PAGE =
  '/examples/webgpu-pointcloud-3d/index.html?count=500000&renderer=webgl';

test('3D point-cloud showcase — load, fallback, camera, benchmark JSON', async ({
  browser,
}) => {
  const context = await browser.newContext({
    javaScriptEnabled: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const notFound = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('response', (res) => {
    if (res.status() === 404) notFound.push(res.url());
  });

  await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => window.__pc3dReady === true || window.__pc3dError != null,
    {},
    { timeout: 90_000 },
  );

  expect(pageErrors, `uncaught page errors:\n${pageErrors.join('\n')}`).toEqual(
    [],
  );
  const ignorable404 = /favicon|apple-touch-icon|\.map$/i;
  const unexpected404 = notFound.filter((u) => !ignorable404.test(u));
  expect(unexpected404, `unexpected 404s:\n${unexpected404.join('\n')}`).toEqual(
    [],
  );
  const unexpectedConsole = consoleErrors.filter((t) => {
    if (/Download the React DevTools/i.test(t)) return false;
    if (/Failed to load resource: the server responded with a status of 404/i.test(t)) {
      return unexpected404.length > 0;
    }
    return true;
  });
  expect(
    unexpectedConsole,
    `console errors:\n${unexpectedConsole.join('\n')}`,
  ).toEqual([]);

  const bodyText = await page.evaluate(() => document.body.innerText);
  expect(bodyText.length, 'page must not go blank').toBeGreaterThan(200);
  expect(bodyText).toMatch(/atomic-vec2u-min-max/i);
  expect(bodyText).toMatch(/WebGPU/i);

  const report = await page.evaluate(() => window.__pc3dReport);
  expect(report, 'window.__pc3dReport').toBeTruthy();
  expect(report.pointCount, 'synthetic cloud loaded').toBe(500000);
  expect(report.featureName).toBe('atomic-vec2u-min-max');
  expect(report.frameTimeMs, 'frame stats').toBeTruthy();
  expect(report.wasm, 'wasm status recorded').toBeTruthy();
  expect(report.camera, 'camera pose').toBeTruthy();
  expect(report.tieRule, 'tie rule').toMatch(/smaller/i);
  expect(report.dispatch, '2D compute dispatch').toBeTruthy();
  expect(report.dispatch.wgX).toBeLessThanOrEqual(65535);
  expect(report.dispatch.wgY).toBeLessThanOrEqual(65535);
  expect(
    report.dispatch.wgX * report.dispatch.wgY * report.dispatch.workgroupSize,
  ).toBeGreaterThanOrEqual(report.pointCount);

  const feature = report.feature === true;
  if (!feature) {
    expect(bodyText, 'unavailable badge when feature missing').toMatch(
      /unavailable|missing|no GPU|WebGPU missing|fallback/i,
    );
    expect(
      report.renderer === 'three-webgl' || report.fallback === true,
      'WebGL fallback active',
    ).toBeTruthy();
  }

  await page.waitForTimeout(400);
  const painted = await page.evaluate(() => {
    const r = window.__pc3dReport;
    return r?.canvas?.nonBlank === true || (r?.canvas?.max ?? 0) > 90;
  });
  expect(painted, 'canvas must not be blank (WebGL fallback or WebGPU)').toBe(
    true,
  );

  const yaw0 = report.camera.yaw;
  await page.locator('#stage').hover();
  await page.mouse.down();
  await page.mouse.move(400, 200, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const yaw1 = await page.evaluate(() => window.__pc3dReport.camera.yaw);
  expect(yaw1, 'orbit drag should change yaw').not.toBe(yaw0);

  await page.locator('#resetBtn').click();
  await page.waitForTimeout(120);
  const yawReset = await page.evaluate(() => window.__pc3dReport.camera.yaw);
  expect(Math.abs(yawReset - 0.72) < 0.05, 'reset restores default yaw').toBe(
    true,
  );

  await page.locator('[data-color="rgb"]').click();
  await page.waitForTimeout(80);
  expect(await page.evaluate(() => window.__pc3dReport.colorMode)).toBe('rgb');
  await page.locator('[data-color="depth"]').click();
  await page.waitForTimeout(80);
  expect(await page.evaluate(() => window.__pc3dReport.colorMode)).toBe('depth');
  await page.locator('[data-color="elevation"]').click();

  await page.locator('[data-view="split"]').click();
  await page.waitForTimeout(200);
  const splitMode = await page.evaluate(() => window.__pc3dReport.viewMode);
  expect(splitMode === 'split' || splitMode === 'webgl').toBeTruthy();

  await page.locator('[data-view="webgl"]').click();
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => window.__pc3dReport.viewMode)).toBe('webgl');

  const overlayCss = await page.evaluate(() => {
    const el = document.getElementById('gpuOverlay');
    const wasHidden = el.hidden;
    el.hidden = true;
    const hiddenDisplay = getComputedStyle(el).display;
    el.hidden = false;
    const shownDisplay = getComputedStyle(el).display;
    el.hidden = wasHidden;
    return { hiddenDisplay, shownDisplay };
  });
  expect(
    overlayCss.hiddenDisplay,
    '.pane-overlay[hidden] must be display:none (not overridden by display:flex)',
  ).toBe('none');
  expect(overlayCss.shownDisplay, '.pane-overlay visible state stays flex').toBe(
    'flex',
  );

  const jsonText = await page.locator('#jsonOut').innerText();
  expect(jsonText.length).toBeGreaterThan(40);
  const parsed = JSON.parse(jsonText);
  expect(parsed.pointCount).toBe(500000);
  expect(parsed.renderer).toBeTruthy();

  console.log('=== webgpu-pointcloud-3d report ===');
  console.log(
    JSON.stringify(
      {
        feature,
        reason: report.reason,
        renderer: report.renderer,
        adapterInfo: report.adapterInfo,
        fps: report.fps,
        frameTimeMs: report.frameTimeMs,
        timestampQuery: report.timestampQuery,
        canvas: report.canvas,
        wasm: report.wasm,
      },
      null,
      2,
    ),
  );
});
