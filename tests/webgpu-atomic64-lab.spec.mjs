// Disposable atomic-vec2u-min-max lab.
// Always asserts: page is not blank, CPU fixture winners match.
// GPU match is required only when the adapter exposes the feature.
// Self-skips GPU assertions when the feature is missing (typical of
// ubuntu-latest CI without a GPU). Never fails solely because WebGPU is absent.

import { test, expect } from '@playwright/test';

const LAB = '/examples/webgpu-atomic64-lab/index.html';

test('atomic64 lab — CPU reference always; GPU match if feature present', async ({
  browser,
}) => {
  const context = await browser.newContext({
    javaScriptEnabled: true,
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const consoleLines = [];
  page.on('console', (msg) => consoleLines.push(`[${msg.type()}] ${msg.text()}`));
  page.on('pageerror', (err) => consoleLines.push(`[pageerror] ${err.message}`));

  await page.goto(LAB, { waitUntil: 'domcontentloaded' });

  await page.waitForFunction(
    () => window.__labResult != null || window.__labError != null,
    {},
    { timeout: 60_000 },
  );

  const pageError = await page.evaluate(() => window.__labError || null);
  const result = await page.evaluate(() => window.__labResult);
  const bodyText = await page.evaluate(() => document.body.innerText);

  expect(bodyText.length, 'page must not go blank').toBeGreaterThan(200);
  expect(bodyText, 'lab heading visible').toMatch(/atomic-vec2u-min-max/i);

  if (pageError && !result) {
    throw new Error(`lab errored with no result: ${pageError}\n${consoleLines.join('\n')}`);
  }

  expect(result, 'window.__labResult').toBeTruthy();
  expect(result.fixture?.ok, 'CPU fixture winners').toBe(true);
  expect(result.comparison?.cpuMs, 'CPU time recorded').toBeGreaterThan(0);
  expect(result.tieRule, 'tie rule documented').toMatch(/smaller point id/i);

  const feature = result.detect?.feature === true;
  console.log('=== atomic64 lab result ===');
  console.log(
    JSON.stringify(
      {
        feature,
        reason: result.detect?.reason,
        adapterInfo: result.detect?.adapterInfo,
        chromeVersion: result.host?.chromeVersion,
        comparison: result.comparison,
        gpu: result.gpu && {
          ran: result.gpu.ran,
          ok: result.gpu.ok,
          match: result.gpu.match,
          mismatch: result.gpu.mismatch,
          gpuMs: result.gpu.gpuMs,
          error: result.gpu.error,
        },
        three: result.three,
      },
      null,
      2,
    ),
  );
  console.log('=== page console ===');
  console.log(consoleLines.join('\n'));

  if (!feature) {
    expect(bodyText, 'unsupported visible when feature missing').toMatch(
      /unsupported|missing|false|no GPU|WebGPU missing|atomic-vec2u-min-max: no/i,
    );
    test.info().annotations.push({
      type: 'notice',
      description: `atomic-vec2u-min-max not exposed (${result.detect?.reason ?? 'unknown'}). CPU fallback asserted.`,
    });
    return;
  }

  expect(result.gpu?.ran, 'GPU ran when feature present').toBe(true);
  expect(result.gpu?.error ?? null, 'GPU path error').toBeNull();
  expect(result.gpu?.ok, 'GPU winner ids match CPU').toBe(true);
  expect(result.gpu?.mismatch, 'zero mismatches').toBe(0);
});
