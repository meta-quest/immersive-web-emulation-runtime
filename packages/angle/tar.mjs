/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The tar the repository's scripts extract archives with. On Windows that is Windows' own bsdtar
// (%SystemRoot%\System32\tar.exe): under Git Bash (GitHub's Windows runners) a bare `tar` is GNU tar, which reads an
// absolute path such as `D:\a\...` as `host:path` and fails ("Cannot connect to D: resolve failed"). actions/cache
// calls System32's tar for the same reason.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/** The tar executable for this platform (System32's on Windows when present, else `tar` on PATH). */
export function systemTar(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const tar = path.join(
      env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows',
      'System32',
      'tar.exe',
    );
    if (existsSync(tar)) return tar;
  }
  return 'tar';
}

/** Extracts a .tar.gz into `dir` (absolute paths are fine on every platform). */
export function extractTarGz(archive, dir, extraArgs = []) {
  execFileSync(systemTar(), ['-xzf', archive, '-C', dir, ...extraArgs], {
    stdio: 'inherit',
  });
}
