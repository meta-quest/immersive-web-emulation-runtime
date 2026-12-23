/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The web platform preludes as a package export (`@iwer/native/preludes`): the single source of truth for the JS
// every @iwer/native host evaluates. The template APK takes the same files in the same order from
// release/template-assets.json at release time; the Node runtime (@iwer/native-node, @iwsdk/runtime-node) reads them
// from here. A fix to a prelude therefore lands once for both.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** What a host needs to build a realm the way the APK's core does. Paths are absolute. */
export interface PreludeManifest {
  /** The package root the paths below live in. */
  root: string;
  /** This @iwer/native's version ({@link preludesVersion}). */
  version: string;
  /** The core bootstrap (`runtime/core/js/bootstrap.js`): evaluated first, returns `(natives, global) => void`. */
  bootstrap: string;
  /** Page preludes, in evaluation order (the APK's `config.preludes`). */
  page: string[];
  /** Worker preludes, in evaluation order (the APK's `config.workers.preludes`), a subset of `page`. */
  worker: string[];
  /** Built but not shipped in the APK (alpha scope), e.g. the IndexedDB prelude. */
  notShipped: string[];
  /** The bundled Canvas 2D fonts (Roboto, Roboto Mono) the APK ships under assets/iwn/fonts. */
  canvas2dFontDir: string;
}

interface TemplateAssets {
  preludes: string[];
  workerPreludes: string[];
  notShipped?: string[];
}

function packageRoot(): string {
  // src/preludes/index.ts in the tree, lib/src/preludes/index.js when built: walk up to this package's root.
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (existsSync(manifest)) {
      const name = (
        JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }
      ).name;
      if (name === '@iwer/native') return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir)
      throw new Error('@iwer/native/preludes: package root not found');
    dir = parent;
  }
}

/**
 * The version of this @iwer/native (its package.json, so a re-packed copy reports the version it was packed as). A
 * host built against @iwer/native compares it with the version it was built against: the preludes and the natives
 * they call change together (@iwer/native, @iwer/native-node and @iwer/native-metavr are released in lockstep).
 */
export function preludesVersion(): string {
  return (
    JSON.parse(
      readFileSync(path.join(packageRoot(), 'package.json'), 'utf8'),
    ) as {
      version: string;
    }
  ).version;
}

/**
 * Reads the prelude manifest and checks that every file exists. Throws with the command that builds them when the
 * preludes were not built (a source checkout before `pnpm --filter @iwer/native run build`).
 */
export function preludeManifest(): PreludeManifest {
  const root = packageRoot();
  const assets = JSON.parse(
    readFileSync(path.join(root, 'release', 'template-assets.json'), 'utf8'),
  ) as TemplateAssets;
  const resolve = (rel: string) => path.join(root, rel);
  const manifest: PreludeManifest = {
    root,
    version: preludesVersion(),
    bootstrap: resolve('runtime/core/js/bootstrap.js'),
    page: assets.preludes.map(resolve),
    worker: assets.workerPreludes.map(resolve),
    notShipped: (assets.notShipped ?? []).map(resolve),
    canvas2dFontDir: resolve('runtime/canvas2d/fonts'),
  };
  const missing = [
    manifest.bootstrap,
    ...manifest.page,
    ...manifest.worker,
    manifest.canvas2dFontDir,
  ].filter((file) => !existsSync(file));
  if (missing.length > 0) {
    throw new Error(
      `@iwer/native/preludes: ${missing.length} prelude file(s) missing, first ${missing[0]}. ` +
        'In a source checkout run `pnpm --filter @iwer/native run build:web`.',
    );
  }
  return manifest;
}
