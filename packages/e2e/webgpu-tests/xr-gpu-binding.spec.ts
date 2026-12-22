/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * Real-WebGPU check of IWER's XRGPUBinding presenter (WGSL present shader,
 * canvas configuration and the sRGB view used for -srgb and float layers).
 * The jest tests mock the GPU, so this is the only check of the pixels.
 *
 * Runs in the `webgpu` Playwright project (see playwright.config.ts), which
 * launches Chromium with SwiftShader WebGPU. Run it alone with
 *   pnpm --filter @iwer/e2e run test:webgpu
 *
 * For each accepted colour format the page clears a projection layer to 0.5
 * and the spec reads back the composited presentation canvas from a
 * screenshot. The presenter writes the linear layer value through the
 * canvas format: a unorm layer shows 0.5 * 255 = 128, while -srgb and
 * rgba16float layers hold linear values and are encoded to sRGB, giving 188.
 */

import { test, expect, type Page } from '@playwright/test';
import type {
  ColorFormatKind,
  FinishResult,
  StartResult,
} from '../src/pages/webgpu-presenter';

const CASES: { kind: ColorFormatKind; expected: number }[] = [
  { kind: 'preferred', expected: 128 },
  { kind: 'srgb', expected: 188 },
  { kind: 'float', expected: 188 },
];
const TOLERANCE = 2;

async function centerPixel(page: Page): Promise<number[]> {
  const png = await page.screenshot();
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    return Array.from(
      ctx.getImageData(img.width >> 1, img.height >> 1, 1, 1).data,
    );
  }, png.toString('base64'));
}

for (const { kind, expected } of CASES) {
  test(`presents a ${kind} projection layer cleared to 0.5 as ${expected}`, async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error(`[browser] ${msg.text()}`);
    });
    await page.goto('/webgpu-presenter.html', {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(() => (window as any).__WEBGPU_READY__);

    const start: StartResult = await page.evaluate(
      ([k, v]) => window.startLayer(k as ColorFormatKind, v as number),
      [kind, 0.5] as const,
    );
    expect(start.error).toBeUndefined();
    console.log(
      `${kind}: colorFormat=${start.colorFormat} canvas=${start.canvasSize?.join('x')}`,
    );
    // let the compositor show the last presented frame
    await page.waitForTimeout(300);

    const [r, g, b, a] = await centerPixel(page);
    console.log(`${kind}: center pixel rgba(${r}, ${g}, ${b}, ${a})`);
    for (const channel of [r, g, b]) {
      expect(Math.abs(channel - expected)).toBeLessThanOrEqual(TOLERANCE);
    }
    expect(a).toBe(255);

    const finish: FinishResult = await page.evaluate(() =>
      window.finishLayer(),
    );
    expect(finish.leftoverCanvas).toBe(false);
    expect(finish.gpuErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
}
