/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Windows: the addon and the ANGLE DLLs link the Microsoft C/C++ runtime dynamically (/MD). The Visual C++ runtime
// DLLs they import (vcruntime140.dll, msvcp140.dll, ...) come from the Visual C++ Redistributable, which this package
// does not ship; the UCRT (api-ms-win-crt-*) is part of Windows 10 and later. Without the Redistributable, Windows
// refuses the addon with "The specified module could not be found", naming only the addon. This module turns that
// failure into a message that says what to install.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Microsoft's permanent link to the latest supported Visual C++ Redistributable for x64 (Visual Studio 2015-2022). */
export const VC_REDIST_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';

/** The `code` of a {@link VcRuntimeMissingError}, stable for hosts (the IWSDK CLI passes it on as `reason`). */
export const VC_RUNTIME_MISSING = 'vc_runtime_missing';

/**
 * How to install the Redistributable, as commands an agent can run in any Windows shell (cmd, PowerShell, Git Bash).
 * Both install per machine, so Windows asks for administrator approval (a UAC prompt) unless the shell is already
 * elevated: the person at the machine must approve it.
 */
export const VC_REDIST_INSTALL = {
  /** winget (Windows 10 1809+ and 11 with App Installer): Microsoft's own winget package. */
  winget:
    'winget install --id Microsoft.VCRedist.2015+.x64 -e --accept-package-agreements --accept-source-agreements',
  /**
   * Without winget: download Microsoft's installer and run it unattended; a failed download stops there, and the exit
   * code is the installer's (0 installed, 3010 installed but Windows needs a restart, 1602/1223 approval declined). No
   * `$`, so bash passes the double-quoted script on unchanged.
   */
  download: `powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing ${VC_REDIST_URL} -OutFile vc_redist.x64.exe -ErrorAction Stop; exit (Start-Process -Wait -PassThru -FilePath .\\vc_redist.x64.exe -ArgumentList '/install /quiet /norestart').ExitCode } catch { throw }"`,
  url: VC_REDIST_URL,
  /** Both installers need administrator rights (per-machine install into System32). */
  needsAdmin: true,
} as const;

/**
 * The addon cannot load because the Visual C++ Redistributable (x64) is missing or outdated. `code` is {@link VC_RUNTIME_MISSING};
 * `missingDlls` names what Windows did not find; `install` says how to fix it; `cause` is the loader's error.
 */
export class VcRuntimeMissingError extends Error {
  readonly code = VC_RUNTIME_MISSING;
  readonly install = VC_REDIST_INSTALL;
  readonly addonPath: string;
  readonly missingDlls: string[];
  readonly outdatedDlls: string[];
  constructor(
    addonPath: string,
    missingDlls: string[],
    options?: { cause?: unknown; outdatedDlls?: string[] },
  ) {
    const outdated = options?.outdatedDlls ?? [];
    const problem = outdated.length
      ? `too old (${outdated.join(', ')} lack exports required by ${addonPath}). Update`
      : `not installed (${addonPath} needs ${missingDlls.join(', ')}). Install`;
    super(
      `@iwer/native-node cannot load on this Windows host: the Microsoft Visual C++ Redistributable (x64) is ${problem} it with \`${VC_REDIST_INSTALL.winget}\` ` +
        `(without winget: run ${VC_REDIST_URL} with /install /quiet /norestart). The installer needs administrator ` +
        `rights: Windows shows a UAC prompt that the person at this machine must approve. Then run the command again`,
      options,
    );
    this.name = 'VcRuntimeMissingError';
    this.addonPath = addonPath;
    this.missingDlls = missingDlls;
    this.outdatedDlls = outdated;
  }
}

/** A DLL the Visual C++ Redistributable installs (vcruntime140.dll, vcruntime140_1.dll, msvcp140.dll, concrt140.dll ...). */
export function isVcRuntimeDll(name: string): boolean {
  return /^(vcruntime|msvcp|concrt|vccorlib|vcomp)\d+(_[a-z0-9_]+)?\.dll$/i.test(
    name,
  );
}

// Read PE directories only to diagnose a failed load. Success needs no file probes.
function peImage(image: string | Buffer) {
  const b = typeof image === 'string' ? readFileSync(image) : image;
  const fail = (why: string): never => {
    throw new Error(`not a PE image: ${why}`);
  };
  if (b.length < 0x40 || b.readUInt16LE(0) !== 0x5a4d) fail('no MZ header');
  const pe = b.readUInt32LE(0x3c);
  if (pe + 24 > b.length || b.readUInt32LE(pe) !== 0x00004550)
    fail('no PE signature');
  const sections = b.readUInt16LE(pe + 6);
  const optSize = b.readUInt16LE(pe + 20);
  const opt = pe + 24;
  const magic = b.readUInt16LE(opt);
  // The data directories follow the PE32 (0x10b) or PE32+ (0x20b) optional header; entry 1 is the import table.
  const dirs = magic === 0x20b ? opt + 112 : magic === 0x10b ? opt + 96 : -1;
  if (dirs < 0) fail(`optional header magic 0x${magic.toString(16)}`);
  const count = b.readUInt32LE(dirs - 4);
  const directory = (i: number) =>
    i < count ? b.readUInt32LE(dirs + 8 * i) : 0;
  const table = opt + optSize;
  const offset = (rva: number): number => {
    for (let i = 0; i < sections; i++) {
      const s = table + i * 40;
      const va = b.readUInt32LE(s + 12);
      const size = Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16));
      if (rva >= va && rva < va + size)
        return rva - va + b.readUInt32LE(s + 20);
    }
    return fail(`RVA 0x${rva.toString(16)} is in no section`);
  };
  const stringAt = (at: number) => {
    const end = b.indexOf(0, at);
    if (at >= b.length || end < 0) return fail('unterminated string');
    return b.toString('latin1', at, end);
  };
  return { b, directory, offset, stringAt, width: magic === 0x20b ? 8 : 4 };
}

function* importsOf(image: string | Buffer) {
  const { b, directory, offset, stringAt, width } = peImage(image);
  const imports = directory(1);
  if (!imports) return;
  for (let d = offset(imports); d + 20 <= b.length; d += 20) {
    const nameRva = b.readUInt32LE(d + 12);
    if (!nameRva) break;
    const lookup = b.readUInt32LE(d) || b.readUInt32LE(d + 16);
    function* symbols() {
      if (!lookup) return;
      for (let i = offset(lookup); ; i += width) {
        // Import by ordinal has the high bit set. Only compare named imports.
        if (b.readUInt8(i + width - 1) & 0x80) continue;
        const rva = b.readUInt32LE(i);
        if (!rva) return;
        yield stringAt(offset(rva) + 2); // skip the 16-bit hint
      }
    }
    yield { dll: stringAt(offset(nameRva)), symbols };
  }
}

/** DLLs imported at load time, in order. Excludes delay-loaded imports. */
export function peImports(image: string | Buffer): string[] {
  return Array.from(importsOf(image), ({ dll }) => dll);
}

function exportedNames(image: Buffer): Set<string> | null {
  const { b, directory, offset, stringAt } = peImage(image);
  if (!directory(0)) return null;
  const exports = offset(directory(0));
  const count = b.readUInt32LE(exports + 24);
  const table = offset(b.readUInt32LE(exports + 32));
  const names = new Set<string>();
  for (let i = 0; i < count; i++) {
    names.add(stringAt(offset(b.readUInt32LE(table + 4 * i))));
  }
  return names;
}

/**
 * Where Windows looks for the DLLs an addon imports. Node loads addons with LoadLibraryExW and
 * LOAD_WITH_ALTERED_SEARCH_PATH: the addon's own directory, System32, the Windows directory, the current directory,
 * then PATH.
 */
export function dllSearchDirs(
  addonPath: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string[] {
  const windir = env.SystemRoot ?? env.windir ?? 'C:\\Windows';
  const dirs = [
    path.win32.dirname(addonPath),
    path.win32.join(windir, 'System32'),
    windir,
    cwd,
    ...(env.PATH ?? env.Path ?? '').split(';'),
  ];
  return [...new Set(dirs.filter(Boolean))];
}

export interface VcRuntimeProbe {
  /** The addon's process platform (default: process.platform). */
  platform?: NodeJS.Platform;
  /** The DLLs the addon imports (default: read from its import table). */
  imports?: string[];
  /** Whether a file exists (default: fs.existsSync). */
  exists?: (file: string) => boolean;
  read?: (file: string) => Buffer;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/** The Visual C++ runtime DLLs the addon imports that are in none of the directories Windows searches. */
export function missingVcRuntimeDlls(
  addonPath: string,
  probe: VcRuntimeProbe = {},
): string[] {
  let imports = probe.imports;
  if (!imports) {
    try {
      imports = peImports(addonPath);
    } catch {
      return [];
    }
  }
  const exists = probe.exists ?? existsSync;
  const dirs = dllSearchDirs(addonPath, probe.env, probe.cwd);
  return imports
    .filter(isVcRuntimeDll)
    .filter((dll) => !dirs.some((dir) => exists(path.win32.join(dir, dll))));
}

// ERROR_PROC_NOT_FOUND can come from any DLL. Only suggest an upgrade if the
// selected runtime actually lacks a symbol the addon needs. Older compatible
// releases work and do not have to match the compiler's version number.
function outdatedVcRuntimeDlls(
  addonPath: string,
  probe: VcRuntimeProbe,
): string[] {
  const read = probe.read ?? readFileSync;
  const exists = probe.exists ?? existsSync;
  const dirs = dllSearchDirs(addonPath, probe.env, probe.cwd);
  const outdated: string[] = [];
  try {
    for (const { dll, symbols } of importsOf(read(addonPath))) {
      if (!isVcRuntimeDll(dll)) continue;
      const file = dirs.map((dir) => path.win32.join(dir, dll)).find(exists);
      if (!file) continue;
      const names = exportedNames(read(file));
      if (names && Array.from(symbols()).some((name) => !names.has(name)))
        outdated.push(dll);
    }
  } catch {
    // Unreadable or malformed image. Preserve the original loader error.
    return [];
  }
  return outdated;
}

/**
 * For an error from loading the addon: when Windows could not load it because the Visual C++ runtime is missing or too old, a
 * {@link VcRuntimeMissingError} that says to install the Redistributable (the original error is its `cause`);
 * otherwise null.
 */
export function vcRuntimeLoadError(
  error: unknown,
  addonPath: string,
  probe: VcRuntimeProbe = {},
): VcRuntimeMissingError | null {
  if ((probe.platform ?? process.platform) !== 'win32') return null;
  const e = error as { code?: unknown; message?: unknown } | null;
  const message = typeof e?.message === 'string' ? e.message : '';
  if (e?.code !== 'ERR_DLOPEN_FAILED') return null;
  if (/specified procedure could not be found/i.test(message)) {
    const outdatedDlls = outdatedVcRuntimeDlls(addonPath, probe);
    return outdatedDlls.length
      ? new VcRuntimeMissingError(addonPath, [], { cause: error, outdatedDlls })
      : null;
  }
  // ERROR_MOD_NOT_FOUND (126): the addon or one of the DLLs it imports was not found.
  if (!/specified module could not be found/i.test(message)) {
    return null;
  }
  const missing = missingVcRuntimeDlls(addonPath, probe);
  if (!missing.length) return null;
  return new VcRuntimeMissingError(addonPath, missing, { cause: error });
}
