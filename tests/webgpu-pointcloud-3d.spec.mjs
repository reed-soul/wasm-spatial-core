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
  expect(bodyText).toMatch(/Smithsonian|Triceratops|CC0/i);
  expect(bodyText).toMatch(/32-bit \(16\+16\)/);
  expect(bodyText).toMatch(/10,000,000/);
  expect(bodyText).toMatch(/20,000,000/);

  const report = await page.evaluate(() => window.__pc3dReport);
  expect(report, 'window.__pc3dReport').toBeTruthy();
  expect(report.pointCount, 'hero cloud loaded at requested count').toBe(500000);
  expect(report.featureName).toBe('atomic-vec2u-min-max');
  expect(
    String(report.source || ''),
    'default hero scene names the Smithsonian scan',
  ).toMatch(/Triceratops|Smithsonian/i);
  expect(String(report.license || bodyText), 'CC0 attribution').toMatch(/CC0/i);
  expect(report.frameTimeMs, 'frame stats').toBeTruthy();
  expect(report.wasm, 'wasm status recorded').toBeTruthy();
  expect(report.camera, 'camera pose').toBeTruthy();
  expect(report.tieRule, 'tie rule').toMatch(/smaller/i);
  expect(report.camera.yaw, 'hero 3/4 yaw').toBeCloseTo(0.78, 1);
  expect(report.camera.distance, 'hero camera pulled in vs old 20-unit floor').toBeLessThan(12);
  expect(report.timestampQuery, 'timestamp-query HUD state').toBeTruthy();
  expect(report.timestampQuery.visible, 'WebGL must hide GPU pass timings').toBe(
    false,
  );
  expect(report.timestampQuery.computeMs).toBeNull();
  expect(report.timestampQuery.resolveMs).toBeNull();
  expect(report.timestampQuery.totalMs).toBeNull();
  expect(String(report.timestampQuery.label || '')).toMatch(/n\/a \(WebGL\)/i);
  expect(
    await page.locator('#liveHudWebglPass').isVisible(),
    'in-viewport HUD shows GPU pass: n/a (WebGL)',
  ).toBe(true);
  expect(
    await page.locator('#liveHudPass').isHidden(),
    'WebGPU pass bar hidden while three.js WebGL is active',
  ).toBe(true);
  expect(await page.locator('#hudGpuPass').innerText()).toMatch(/n\/a \(WebGL\)/i);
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
  expect(Math.abs(yawReset - yaw0) < 0.05, 'reset restores default hero yaw').toBe(
    true,
  );
  expect(Math.abs(yawReset - 0.78) < 0.05, 'reset yaw is the 3/4 hero pose').toBe(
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
  const webglHud = await page.evaluate(() => {
    const r = window.__pc3dReport;
    return {
      label: r.timestampQuery?.label,
      visible: r.timestampQuery?.visible,
      computeMs: r.timestampQuery?.computeMs,
      passHidden: document.getElementById('liveHudPass')?.hidden,
      webglShown: !document.getElementById('liveHudWebglPass')?.hidden,
    };
  });
  expect(webglHud.visible).toBe(false);
  expect(webglHud.computeMs).toBeNull();
  expect(String(webglHud.label)).toMatch(/n\/a \(WebGL\)/i);
  expect(webglHud.passHidden).toBe(true);
  expect(webglHud.webglShown).toBe(true);

  const u32Btn = page.locator('[data-pack="u32"]');
  expect(await u32Btn.count(), '32-bit (16+16) renderer toggle exists').toBe(1);
  if (await u32Btn.isEnabled()) {
    await u32Btn.click();
    await page.waitForTimeout(200);
    const packed = await page.evaluate(() => window.__pc3dReport.gpuPacking);
    expect(packed, '32-bit (16+16) packing toggle').toBe('u32');
    await page.locator('[data-view="webgl"]').click();
    await page.waitForTimeout(120);
  }

  const hudBefore = await page.locator('#liveHud').isVisible();
  expect(hudBefore, 'in-viewport HUD visible by default').toBe(true);
  await page.keyboard.press('h');
  await page.waitForTimeout(80);
  expect(await page.locator('#liveHud').isVisible()).toBe(false);
  await page.keyboard.press('h');
  await page.waitForTimeout(80);
  expect(await page.locator('#liveHud').isVisible()).toBe(true);

  const countValues = await page.locator('#countSelect option').evaluateAll((opts) =>
    opts.map((o) => o.value),
  );
  expect(countValues).toEqual(
    expect.arrayContaining(['500000', '10000000', '20000000']),
  );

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
  expect(parsed.gpuPacking === 'u32' || parsed.gpuPacking === 'atomic64').toBeTruthy();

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

test('32-bit (16+16) WebGPU mode loads the CC0 hero without errors', async ({
  browser,
}) => {
  const context = await browser.newContext({
    javaScriptEnabled: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  await page.goto(
    '/examples/webgpu-pointcloud-3d/index.html?count=500000&renderer=webgpu&pack=u32',
    { waitUntil: 'domcontentloaded' },
  );
  await page.waitForFunction(
    () => window.__pc3dReady === true || window.__pc3dError != null,
    {},
    { timeout: 90_000 },
  );

  expect(pageErrors, `uncaught page errors:\n${pageErrors.join('\n')}`).toEqual(
    [],
  );
  expect(
    consoleErrors.filter((t) => !/Download the React DevTools/i.test(t)),
    `console errors:\n${consoleErrors.join('\n')}`,
  ).toEqual([]);

  const report = await page.evaluate(() => window.__pc3dReport);
  expect(report.pointCount).toBe(500000);
  expect(report.gpuPacking).toBe('u32');
  expect(report.error, 'no runtime error').toBeFalsy();
  expect(String(report.source || '')).toMatch(/Triceratops|Smithsonian/i);
  expect(report.dispatch.wgX).toBeLessThanOrEqual(65535);
  expect(
    report.dispatch.wgX * report.dispatch.wgY * report.dispatch.workgroupSize,
  ).toBeGreaterThanOrEqual(500000);
  if (report.maxPointCapacity > 0) {
    expect(
      report.viewMode,
      'renderer=webgpu&pack=u32 should keep the GPU pane when a device exists',
    ).toBe('webgpu');
    expect(report.renderer).toBe('webgpu-u32-16-16');
  } else {
    expect(
      report.renderer === 'three-webgl' || report.fallback === true,
      'falls back cleanly when WebGPU device is missing',
    ).toBeTruthy();
  }
});
