/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The Windows addon links the C/C++ runtime dynamically (/MD). Without the Visual C++ Redistributable, loading it must
// fail with a message that says to install it, not with the Windows loader's "The specified module could not be found".
// Runs on every host: the PE images and the loader errors are synthesized; on Windows the real addon's imports are
// checked too.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { prebuiltAddonPath } from '../src/index.ts';
import {
  VC_REDIST_INSTALL,
  VC_REDIST_URL,
  VC_RUNTIME_MISSING,
  VcRuntimeMissingError,
  dllSearchDirs,
  isVcRuntimeDll,
  missingVcRuntimeDlls,
  peImports,
  vcRuntimeLoadError,
} from '../src/vc-runtime.ts';

/** A minimal PE32+ image with one section that holds an import directory naming `dlls`. */
function fakePe(dlls: string[]): Buffer {
  const b = Buffer.alloc(0x800);
  b.write('MZ', 0, 'latin1');
  const pe = 0x80;
  b.writeUInt32LE(pe, 0x3c);
  b.writeUInt32LE(0x00004550, pe); // "PE\0\0"
  b.writeUInt16LE(0x8664, pe + 4); // x64
  b.writeUInt16LE(1, pe + 6); // one section
  const optSize = 240;
  b.writeUInt16LE(optSize, pe + 20);
  const opt = pe + 24;
  b.writeUInt16LE(0x20b, opt); // PE32+
  b.writeUInt32LE(16, opt + 108); // NumberOfRvaAndSizes
  const sectionVa = 0x1000;
  const sectionRaw = 0x400;
  b.writeUInt32LE(sectionVa, opt + 112 + 8); // import directory RVA
  b.writeUInt32LE((dlls.length + 1) * 20, opt + 112 + 12);
  const sec = opt + optSize;
  b.write('.idata', sec, 'latin1');
  b.writeUInt32LE(0x400, sec + 8); // VirtualSize
  b.writeUInt32LE(sectionVa, sec + 12);
  b.writeUInt32LE(0x400, sec + 16); // SizeOfRawData
  b.writeUInt32LE(sectionRaw, sec + 20);
  let name = 0x200;
  dlls.forEach((dll, i) => {
    b.writeUInt32LE(sectionVa + name, sectionRaw + i * 20 + 12);
    b.write(`${dll}\0`, sectionRaw + name, 'latin1');
    name += dll.length + 1;
  });
  return b;
}

/** The error Node throws when LoadLibraryExW fails with ERROR_MOD_NOT_FOUND. */
function dlopenError(addon: string): Error {
  return Object.assign(
    new Error(`The specified module could not be found.\r\n\\\\?\\${addon}`),
    { code: 'ERR_DLOPEN_FAILED' },
  );
}

const ADDON =
  'C:\\app\\node_modules\\@iwer\\native-node\\prebuilds\\win32-x64\\node-137\\iwn_native.node';
const ENV = {
  SystemRoot: 'C:\\Windows',
  PATH: 'C:\\Program Files\\nodejs;C:\\tools',
};
const IMPORTS = [
  'WINMM.dll',
  'MSVCP140.dll',
  'VCRUNTIME140.dll',
  'VCRUNTIME140_1.dll',
  'api-ms-win-crt-runtime-l1-1-0.dll',
  'KERNEL32.dll',
];
/** A file system with the given files (case-insensitive, as NTFS). */
const fsWith =
  (...files: string[]) =>
  (file: string) =>
    files.some((f) => f.toLowerCase() === file.toLowerCase());
const SYSTEM32_RUNTIME = [
  'C:\\Windows\\System32\\MSVCP140.dll',
  'C:\\Windows\\System32\\vcruntime140.dll',
  'C:\\Windows\\System32\\vcruntime140_1.dll',
];

test('peImports reads the import directory of a PE32+ image', () => {
  assert.deepEqual(peImports(fakePe(IMPORTS)), IMPORTS);
  assert.deepEqual(peImports(fakePe([])), []);
  assert.throws(
    () => peImports(Buffer.from('not a PE file at all, just text')),
    /not a PE image/,
  );
});

test('only the Redistributable DLLs count as the Visual C++ runtime (the UCRT and system DLLs come with Windows)', () => {
  assert.deepEqual(IMPORTS.filter(isVcRuntimeDll), [
    'MSVCP140.dll',
    'VCRUNTIME140.dll',
    'VCRUNTIME140_1.dll',
  ]);
  assert.ok(isVcRuntimeDll('msvcp140_atomic_wait.dll'));
  assert.ok(isVcRuntimeDll('concrt140.dll'));
  assert.ok(!isVcRuntimeDll('api-ms-win-crt-heap-l1-1-0.dll'));
  assert.ok(!isVcRuntimeDll('ucrtbase.dll'));
  assert.ok(!isVcRuntimeDll('node.exe'));
});

test('the search follows LoadLibraryExW with LOAD_WITH_ALTERED_SEARCH_PATH', () => {
  assert.deepEqual(dllSearchDirs(ADDON, ENV, 'C:\\work'), [
    'C:\\app\\node_modules\\@iwer\\native-node\\prebuilds\\win32-x64\\node-137',
    'C:\\Windows\\System32',
    'C:\\Windows',
    'C:\\work',
    'C:\\Program Files\\nodejs',
    'C:\\tools',
  ]);
});

test('without the Redistributable, the load error says to install it and names the missing DLLs', () => {
  const original = dlopenError(ADDON);
  const error = vcRuntimeLoadError(original, ADDON, {
    platform: 'win32',
    imports: IMPORTS,
    exists: fsWith(),
    env: ENV,
    cwd: 'C:\\work',
  });
  assert.ok(error);
  assert.match(
    error.message,
    /Microsoft Visual C\+\+ Redistributable \(x64\) is not installed/,
  );
  assert.match(
    error.message,
    /needs MSVCP140\.dll, VCRUNTIME140\.dll, VCRUNTIME140_1\.dll\)/,
  );
  assert.ok(error.message.includes(VC_REDIST_URL));
  assert.ok(error.message.includes(ADDON));
  assert.equal(error.cause, original);
  // Structured for hosts: a stable code, the DLLs, how to install, and that a person must approve it.
  assert.ok(error instanceof VcRuntimeMissingError);
  assert.equal(error.code, VC_RUNTIME_MISSING);
  assert.equal(error.code, 'vc_runtime_missing');
  assert.deepEqual(error.missingDlls, [
    'MSVCP140.dll',
    'VCRUNTIME140.dll',
    'VCRUNTIME140_1.dll',
  ]);
  assert.equal(error.addonPath, ADDON);
  assert.equal(error.install, VC_REDIST_INSTALL);
  assert.ok(error.message.includes(VC_REDIST_INSTALL.winget));
  assert.match(
    error.message,
    /UAC prompt that the person at this machine must approve/,
  );
  assert.match(error.message, /Then run the command again$/);
});

test('the install commands: winget, else the downloaded installer run unattended; both need an administrator', () => {
  assert.equal(
    VC_REDIST_INSTALL.winget,
    'winget install --id Microsoft.VCRedist.2015+.x64 -e --accept-package-agreements --accept-source-agreements',
  );
  assert.equal(
    VC_REDIST_INSTALL.download,
    `powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing https://aka.ms/vs/17/release/vc_redist.x64.exe -OutFile vc_redist.x64.exe -ErrorAction Stop; exit (Start-Process -Wait -PassThru -FilePath .\\vc_redist.x64.exe -ArgumentList '/install /quiet /norestart').ExitCode } catch { throw }"`,
  );
  // One double-quoted argument with no `$` or backtick: cmd, PowerShell and bash pass it to powershell unchanged.
  assert.doesNotMatch(VC_REDIST_INSTALL.download, /[$`]/);
  assert.equal(VC_REDIST_INSTALL.download.split('"').length, 3);
  assert.equal(VC_REDIST_INSTALL.url, VC_REDIST_URL);
  assert.equal(VC_REDIST_INSTALL.needsAdmin, true);
});

test('one missing runtime DLL is enough (a partial or older Redistributable)', () => {
  const error = vcRuntimeLoadError(dlopenError(ADDON), ADDON, {
    platform: 'win32',
    imports: IMPORTS,
    exists: fsWith(SYSTEM32_RUNTIME[0]!, SYSTEM32_RUNTIME[1]!),
    env: ENV,
  });
  assert.match(error?.message ?? '', /needs VCRUNTIME140_1\.dll\)/);
});

test('a runtime found anywhere on the search path is not reported (System32, next to the addon, PATH)', () => {
  for (const dir of [
    'C:\\Windows\\System32',
    'C:\\tools',
    dllSearchDirs(ADDON, ENV)[0]!,
  ]) {
    const files = [
      'MSVCP140.dll',
      'VCRUNTIME140.dll',
      'VCRUNTIME140_1.dll',
    ].map((f) => `${dir}\\${f}`);
    assert.equal(
      vcRuntimeLoadError(dlopenError(ADDON), ADDON, {
        platform: 'win32',
        imports: IMPORTS,
        exists: fsWith(...files),
        env: ENV,
      }),
      null,
      dir,
    );
  }
});

test('only diagnose an old runtime when a required named export is absent', () => {
  const addon = fakePe(['MSVCP140.dll']);
  addon.writeUInt32LE(0x1100, 0x400); // import lookup table
  addon.writeUInt32LE(0x1180, 0x500);
  addon.write('new_function\\0', 0x582, 'latin1');
  const runtime = fakePe([]);
  runtime.writeUInt32LE(0x1100, 0x80 + 24 + 112); // export directory
  runtime.writeUInt32LE(1, 0x500 + 24);
  runtime.writeUInt32LE(0x1180, 0x500 + 32);
  runtime.writeUInt32LE(0x1200, 0x580);
  runtime.write('old_function\\0', 0x600, 'latin1');
  const cause = Object.assign(
    new Error('The specified procedure could not be found.'),
    { code: 'ERR_DLOPEN_FAILED' },
  );
  const diagnose = () =>
    vcRuntimeLoadError(cause, ADDON, {
      platform: 'win32',
      env: ENV,
      exists: fsWith(...SYSTEM32_RUNTIME),
      read: (file) => (file === ADDON ? addon : runtime),
    });
  const error = diagnose();
  assert.ok(error instanceof VcRuntimeMissingError);
  assert.deepEqual(error.outdatedDlls, ['MSVCP140.dll']);
  assert.deepEqual(error.missingDlls, []);
  assert.match(error.message, /too old/);
  assert.equal(error.cause, cause);
  assert.equal(error.code, VC_RUNTIME_MISSING);
  runtime.write('new_function\\0', 0x600, 'latin1');
  assert.equal(diagnose(), null);
  runtime.writeUInt32LE(0xffffffff, 0x580);
  assert.equal(diagnose(), null);
});

test('other load failures are left alone', () => {
  const probe = { imports: IMPORTS, exists: fsWith(), env: ENV };
  // not Windows
  assert.equal(
    vcRuntimeLoadError(dlopenError(ADDON), ADDON, {
      ...probe,
      platform: 'linux',
    }),
    null,
  );
  // another loader error (a 32-bit or damaged addon)
  const bad = Object.assign(new Error('%1 is not a valid Win32 application.'), {
    code: 'ERR_DLOPEN_FAILED',
  });
  assert.equal(
    vcRuntimeLoadError(bad, ADDON, { ...probe, platform: 'win32' }),
    null,
  );
  // not a dlopen error at all
  assert.equal(
    vcRuntimeLoadError(new TypeError('x'), ADDON, {
      ...probe,
      platform: 'win32',
    }),
    null,
  );
  assert.equal(
    vcRuntimeLoadError(undefined, ADDON, { ...probe, platform: 'win32' }),
    null,
  );
  // an addon that imports no Visual C++ runtime DLL (a static-runtime build): the original error stands
  assert.equal(
    vcRuntimeLoadError(dlopenError(ADDON), ADDON, {
      ...probe,
      platform: 'win32',
      imports: ['KERNEL32.dll', 'WINMM.dll'],
    }),
    null,
  );
  // an unreadable addon: no claim about the runtime
  assert.deepEqual(
    missingVcRuntimeDlls('C:\\nonexistent\\iwn_native.node', {
      exists: fsWith(),
      env: ENV,
    }),
    [],
  );
});

const winAddon = process.platform === 'win32' ? prebuiltAddonPath() : '';
test(
  'Windows: the prebuilt addon imports the Visual C++ runtime this check looks for, and none ships next to it',
  {
    skip:
      !winAddon || !existsSync(winAddon)
        ? 'needs the win32 prebuild on Windows'
        : false,
  },
  () => {
    const runtime = peImports(winAddon).filter(isVcRuntimeDll);
    assert.ok(
      runtime.some((d) => /^vcruntime140\.dll$/i.test(d)),
      `imports: ${runtime.join(', ')}`,
    );
    for (const dll of runtime) {
      assert.ok(
        !existsSync(`${dllSearchDirs(winAddon)[0]}\\${dll}`),
        `${dll} next to the addon`,
      );
    }
  },
);
