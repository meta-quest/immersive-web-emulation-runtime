/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// A minimal host for the addon tests: one node:vm realm with the addon's natives installed, the core bootstrap
// and the page preludes from @iwer/native/preludes (the files the APK ships), and Node-backed timers. Enough to run
// web API calls against the real natives; the full host is @iwsdk/runtime-node.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { loadAddon, resolveNativeArtifacts } from '../src/index.ts';

export interface TestRealm {
  global: Record<string, any>;
  run<T = unknown>(source: string): T;
  logs: string[];
  close(): void;
}

let configured = false;

export function createTestRealm(options: {
  storageDir: string;
  shaderCacheDir?: string;
  canvas2dAssetRoot?: string;
  modules?: string[];
}): TestRealm {
  const addon = loadAddon();
  const artifacts = resolveNativeArtifacts();
  if (!configured) {
    addon.configure({
      storageDir: options.storageDir,
      canvas2dAssetRoot:
        options.canvas2dAssetRoot ?? path.dirname(artifacts.canvas2dFontDir),
      glAngleDir: artifacts.angleDir,
      glShaderCacheDir: options.shaderCacheDir,
    });
    configured = true;
  }
  const context = vm.createContext({}, { name: 'native-node test realm' });
  const global = vm.runInContext('globalThis', context) as Record<string, any>;
  const natives = addon.install(
    global,
    options.modules ?? ['image', 'gl', 'canvas2d', 'audio', 'storage'],
  );
  const timers = new Map<number, NodeJS.Timeout>();
  const logs: string[] = [];
  let hooks: any = null;
  let seq = 0;
  let closed = false;
  const report = (error: unknown) =>
    logs.push(`uncaught: ${String((error as Error)?.stack ?? error)}`);
  Object.assign(natives, {
    core: {
      isWorker: false,
      workerName: '',
      documentUrl: 'https://app.local/',
      log: (_level: number, line: string) => logs.push(line),
      reportError: report,
      timerAdd(ms: number, repeat: boolean) {
        const id = ++seq;
        const fire = () => {
          if (closed) return;
          if (!repeat) timers.delete(id);
          try {
            hooks?.timer(id);
          } catch (error) {
            report(error);
          }
        };
        timers.set(
          id,
          repeat
            ? setInterval(fire, Math.max(1, ms))
            : setTimeout(fire, Math.max(0, ms)),
        );
        return id;
      },
      timerClear(id: number) {
        clearTimeout(timers.get(id));
        clearInterval(timers.get(id));
        timers.delete(id);
      },
      requestFrame() {},
      enqueueMicrotask: (cb: () => void) => queueMicrotask(cb),
      setHooks: (h: unknown) => {
        hooks = h;
      },
      inspectorSessions: () => 0,
      lifecycleState: () => ({
        visibilityState: 'visible',
        focused: true,
        readyState: 'complete',
      }),
      documentSource: () =>
        '<!doctype html><html><head><title>t</title></head><body></body></html>',
      setBlobResolver() {},
    },
    clock: {
      now: () => performance.now(),
      timeOrigin: () => performance.timeOrigin,
    },
    crypto: { random: (bytes: Uint8Array) => webcrypto.getRandomValues(bytes) },
    device: {
      info: () => ({
        model: 'test',
        androidRelease: '',
        languages: ['en-US'],
        hardwareConcurrency: 4,
      }),
    },
    config: {
      url: 'https://app.local/',
      scope: 'window',
      viewport: { width: 64, height: 64 },
    },
  });
  global.__iwn = natives;
  const run = <T>(source: string, filename = 'test.js'): T =>
    vm.runInContext(source, context, { filename }) as T;
  const install = run<(n: unknown, g: unknown) => void>(
    readFileSync(artifacts.bootstrapPath, 'utf8'),
    'bootstrap.js',
  );
  install(natives, global);
  for (const prelude of artifacts.pagePreludes)
    run(readFileSync(prelude, 'utf8'), prelude);
  return {
    global,
    run,
    logs,
    close() {
      closed = true;
      for (const t of timers.values()) clearTimeout(t);
    },
  };
}
