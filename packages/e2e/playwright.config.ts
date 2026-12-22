/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import { defineConfig } from '@playwright/test';

const chromiumExecutablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

/** WebGPU on SwiftShader's Vulkan adapter. */
const webgpuArgs = [
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
  '--no-sandbox',
];

export default defineConfig({
  timeout: 60_000,
  retries: 0,
  use: {
    browserName: 'chromium',
    headless: true,
    baseURL: 'http://localhost:5173',
  },
  projects: [
    {
      // WebXR spec suites (WebGL on SwiftShader)
      name: 'webxr',
      testDir: './tests',
      use: {
        launchOptions: {
          executablePath: chromiumExecutablePath,
          args: [
            '--use-gl=swiftshader',
            '--enable-unsafe-swiftshader',
            '--no-sandbox',
          ],
        },
      },
    },
    {
      // XRGPUBinding on real WebGPU; the browser has no XRGPUBinding itself
      name: 'webgpu',
      testDir: './webgpu-tests',
      use: {
        viewport: { width: 400, height: 300 },
        launchOptions: {
          executablePath: chromiumExecutablePath,
          args: webgpuArgs,
        },
      },
    },
    {
      // the same specs in a browser that exposes its own XRGPUBinding
      name: 'webgpu-native-binding',
      testDir: './webgpu-tests',
      use: {
        viewport: { width: 400, height: 300 },
        launchOptions: {
          executablePath: chromiumExecutablePath,
          args: [...webgpuArgs, '--enable-blink-features=WebXRGPUBinding'],
        },
      },
    },
  ],
  webServer: {
    command: 'pnpm vite --config vite.config.ts',
    port: 5173,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
