/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

/**
 * `device.supportsWebGPUXR` in the four combinations of IWER's binding (on, or
 * off because the page has no WebGPU) and the browser's own XRGPUBinding
 * (absent in the `webgpu` project, present in `webgpu-native-binding`).
 * The browser's binding cannot bind an emulated session, so it must never
 * make the capability true. WebGL sessions must work in every case.
 */

import { test, expect } from '@playwright/test';

for (const iwerBinding of [true, false]) {
  test(`IWER binding ${iwerBinding ? 'on' : 'off'}: the capability matches the sessions`, async ({
    page,
  }, testInfo) => {
    const browserHasBinding = testInfo.project.name === 'webgpu-native-binding';
    if (!iwerBinding) {
      await page.addInitScript(() => {
        Object.defineProperty(Navigator.prototype, 'gpu', {
          value: undefined,
          configurable: true,
        });
      });
    }
    await page.goto('/webgpu-presenter.html', {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(() => window.__WEBGPU_READY__);

    expect(await page.evaluate(() => window.probeCapability())).toEqual({
      browserBinding: browserHasBinding ? 'function' : 'undefined',
      supportedBeforeInstall: false,
      supportedAfterSkippedInstall: false,
      supported: iwerBinding,
      activeBinding: iwerBinding ? 'iwer' : 'none',
      requiredSession: iwerBinding ? 'granted' : 'NotSupportedError',
      optionalGranted: iwerBinding,
      webglFrames: 5,
      supportedAfterUninstall: false,
      restored: true,
    });
  });
}
