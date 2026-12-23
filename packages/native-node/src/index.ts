/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// @iwer/native-node: the @iwer/native runtime modules as a Node addon, plus where the preludes are. Hosts (the IWSDK
// Node runtime) take everything they evaluate from here: the addon for this Node ABI and the core bootstrap and
// web platform preludes from `@iwer/native/preludes`, the same files the template APK ships.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { vcRuntimeLoadError } from './vc-runtime.ts';

export {
  VC_REDIST_INSTALL,
  VC_REDIST_URL,
  VC_RUNTIME_MISSING,
  VcRuntimeMissingError,
  missingVcRuntimeDlls,
  peImports,
  vcRuntimeLoadError,
} from './vc-runtime.ts';

/** The Node majors a prebuilt addon exists for (one per V8 ABI; see README.md, Platforms). */
export const SUPPORTED_NODE_MAJORS = [24] as const;
/** The `<platform>-<arch>` pairs with prebuilds. */
export const SUPPORTED_PLATFORMS = [
  'linux-x64',
  'win32-x64',
  'darwin-arm64',
] as const;

const require = createRequire(import.meta.url);

/** @iwer/native's preludes, loaded on use: an older version has no such export, and that must not fail the import. */
const preludesModule = () =>
  require('@iwer/native/preludes') as typeof import('@iwer/native/preludes');

/** The version of the installed @iwer/native, or null without one. */
function installedCoreVersion(): string | null {
  try {
    return (require('@iwer/native/package.json') as { version: string })
      .version;
  } catch {
    return null;
  }
}

/** Override the addon file (a local build): the path of an `iwn_native.node`. */
export const ADDON_PATH_ENV = 'IWER_NATIVE_NODE_ADDON';

/** What a host loads: the addon and the preludes, all absolute paths. */
export interface NativeArtifacts {
  addonPath: string;
  addonVersion: string;
  bootstrapPath: string;
  /** Page preludes in the APK's evaluation order. */
  pagePreludes: string[];
  /** Worker preludes in the APK's evaluation order. */
  workerPreludes: string[];
  canvas2dFontDir: string;
  /** The ANGLE bundle the addon renders WebGL with (pass it to `configure` as `glAngleDir`). */
  angleDir: string;
}

/** The addon's JS surface (src/addon.cc). */
export interface NativeAddon {
  configure(options: {
    storageDir?: string;
    canvas2dAssetRoot?: string;
    glShaderCacheDir?: string;
    glAngleDir?: string;
  }): boolean;
  install(global: object, modules: string[]): Record<string, unknown>;
  stats(): { tasksRun: number; tasksQueued: number; loopRefs: number };
  performMicrotaskCheckpoint(): void;
  /** Writes pending localStorage changes and waits for them; loadAddon() calls it when the process exits. */
  flushStorage(): void;
  /** Writes the shader cache and stops its writer thread; loadAddon() calls it when the process exits. */
  stopShaderCacheWriter(): void;
  version: string;
  nodeAbi: number;
  v8Version: string;
  modules: string[];
}

function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (
      existsSync(manifest) &&
      (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name ===
        '@iwer/native-node'
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir)
      throw new Error('@iwer/native-node: package root not found');
    dir = parent;
  }
}

/**
 * The @iwer/native version this package is built against: its own. @iwer/native, @iwer/native-node and
 * @iwer/native-metavr are released in lockstep (one version; scripts/lockstep.mjs at the IWER root), and both
 * package.json versions move together when a set re-packs them.
 */
export function builtAgainstVersion(root = packageRoot()): string {
  return (
    JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      version: string;
    }
  ).version;
}

/**
 * Why the installed @iwer/native (its preludes) cannot run with this addon, or null. The preludes call the addon's
 * natives, and the two change together, so only the version this package was built against is accepted.
 */
export function preludesVersionProblem(
  installed: string | null,
  builtAgainst: string,
): string | null {
  if (installed === builtAgainst) return null;
  return (
    `@iwer/native-node ${builtAgainst} needs @iwer/native ${builtAgainst} (the preludes it was built against), ` +
    `but ${installed ? `@iwer/native ${installed}` : 'no @iwer/native'} is installed: install the same version of both ` +
    `(they are released in lockstep: npm install @iwer/native@${builtAgainst} @iwer/native-node@${builtAgainst})`
  );
}

/** `prebuilds/<platform>-<arch>/node-<abi>/iwn_native.node`, the layout scripts/build.mjs writes. */
export function prebuiltAddonPath(root = packageRoot()): string {
  return path.join(
    root,
    'prebuilds',
    `${process.platform}-${process.arch}`,
    `node-${process.versions.modules}`,
    'iwn_native.node',
  );
}

/** Whether this process can load the addon; `reason` says why not, in one actionable sentence. */
export function nativeSupport(): {
  supported: boolean;
  reason?: string;
  addonPath?: string;
  angleDir?: string;
} {
  const versionProblem = preludesVersionProblem(
    installedCoreVersion(),
    builtAgainstVersion(),
  );
  if (versionProblem) return { supported: false, reason: versionProblem };
  const platform = `${process.platform}-${process.arch}`;
  if (!(SUPPORTED_PLATFORMS as readonly string[]).includes(platform)) {
    return {
      supported: false,
      reason: `@iwer/native-node has no build for ${platform} (${SUPPORTED_PLATFORMS.join(', ')})`,
    };
  }
  const major = Number(process.versions.node.split('.')[0]);
  if (!(SUPPORTED_NODE_MAJORS as readonly number[]).includes(major)) {
    return {
      supported: false,
      reason: `@iwer/native-node supports Node ${SUPPORTED_NODE_MAJORS.join(', ')}; this is Node ${process.versions.node}`,
    };
  }
  const addonPath = process.env[ADDON_PATH_ENV]
    ? path.resolve(process.env[ADDON_PATH_ENV]!)
    : prebuiltAddonPath();
  if (!existsSync(addonPath)) {
    return {
      supported: false,
      reason: `no @iwer/native-node addon for Node ABI ${process.versions.modules} at ${addonPath}; build it with \`pnpm --filter @iwer/native-node run build\` (README.md, Building)`,
    };
  }
  const sideMissing = (ADDON_SIDE_FILES[process.platform] ?? []).filter(
    (f) => !existsSync(path.join(path.dirname(addonPath), f)),
  );
  if (sideMissing.length) {
    return {
      supported: false,
      reason: `the @iwer/native-node install is incomplete: ${sideMissing.join(', ')} missing next to ${addonPath}`,
    };
  }
  const software = process.env.IWN_GL_SOFTWARE;
  if (process.platform === 'darwin' && software && software !== '0') {
    // The addon refuses it as well; said here, it is a support failure before the runtime starts.
    return {
      supported: false,
      reason:
        'IWN_GL_SOFTWARE=1 asks for a CPU rasterizer, and macOS has none (ANGLE renders on Metal); unset IWN_GL_SOFTWARE',
    };
  }
  const angle = angleBundle();
  if (!angle.ok) {
    return { supported: false, reason: angle.reason };
  }
  return { supported: true, addonPath, angleDir: angle.dir };
}

/** The files of each platform's ANGLE bundle (packages/angle/build.sh writes them). */
export const ANGLE_BUNDLE_FILES: Readonly<Record<string, readonly string[]>> = {
  linux: [
    'libEGL_angle.so',
    'libGLESv2_angle.so',
    'libvulkan.so.1',
    'libvulkan_lvp.so',
    'lvp_icd.json',
  ],
  win32: ['libEGL_angle.dll', 'libGLESv2_angle.dll'],
  darwin: ['libEGL_angle.dylib', 'libGLESv2_angle.dylib'],
};

/** The package that ships each platform's ANGLE bundle (an optional dependency, installed on that platform only). */
export const ANGLE_PACKAGES: Readonly<Record<string, string>> = {
  'linux-x64': '@iwer/angle-linux-x64',
  'win32-x64': '@iwer/angle-win32-x64',
  'darwin-arm64': '@iwer/angle-darwin-arm64',
};

/**
 * Files that must sit next to the addon itself, per platform. None: the Windows addon links the C/C++ runtime
 * dynamically and takes it from the Visual C++ Redistributable installed on the host; no runtime DLL ships.
 */
export const ADDON_SIDE_FILES: Readonly<Record<string, readonly string[]>> = {};

/** Development override for the ANGLE bundle directory (the addon reads the same variable). */
export const ANGLE_DIR_ENV = 'IWN_ANGLE_DIR';

/**
 * The ANGLE bundle: IWN_ANGLE_DIR, else `bundle/` of the installed @iwer/angle-<platform> package. The addon is
 * told the directory (`configure({ glAngleDir })`); IWN_ANGLE_DIR wins there too.
 */
export function angleBundle():
  | { ok: true; dir: string }
  | { ok: false; reason: string } {
  const files = ANGLE_BUNDLE_FILES[process.platform] ?? [];
  const override = process.env[ANGLE_DIR_ENV];
  const pkg = ANGLE_PACKAGES[`${process.platform}-${process.arch}`];
  let dir: string;
  if (override) {
    dir = path.resolve(override);
  } else {
    if (!pkg) {
      return {
        ok: false,
        reason: `no ANGLE bundle package for ${process.platform}-${process.arch}`,
      };
    }
    try {
      dir = path.join(
        path.dirname(
          createRequire(import.meta.url).resolve(`${pkg}/package.json`),
        ),
        'bundle',
      );
    } catch {
      return {
        ok: false,
        reason: `${pkg} is not installed: it ships the ANGLE bundle WebGL renders with, as an optional dependency of @iwer/native-node for this platform. An install that leaves out optional packages (--omit=optional) skips it: run \`npm install --include=optional\`, or set ${ANGLE_DIR_ENV} to a bundle (packages/angle/build.sh)`,
      };
    }
  }
  const missing = files.filter((f) => !existsSync(path.join(dir, f)));
  if (missing.length === files.length) {
    return {
      ok: false,
      reason: override
        ? `${ANGLE_DIR_ENV}=${override} holds no ANGLE bundle (${files[0]}); build one with packages/angle/build.sh`
        : `${pkg} has no bundle in ${dir}; reinstall it`,
    };
  }
  if (missing.length) {
    return {
      ok: false,
      reason: `the ANGLE bundle in ${dir} is incomplete (missing ${missing.join(', ')})${override ? '' : `; reinstall ${pkg}`}`,
    };
  }
  const damaged = damagedBundleFile(dir);
  if (damaged) {
    return {
      ok: false,
      reason: `the ANGLE bundle in ${dir} is damaged (${damaged})${pkg && !override ? `; reinstall ${pkg}` : ''}`,
    };
  }
  return { ok: true, dir };
}

/** Files already hashed in this process, by path, size and mtime: a dev server checks its bundle once. */
const verifiedBundleFiles = new Set<string>();

/**
 * Checks the bundle against its BUNDLE.files (`<bytes> <sha256> <name>` per file): sizes, then SHA-256 contents.
 * Hashing costs about 90 ms for the Linux bundle (79 MB), 8 ms on Windows and 6 ms on macOS, once per process and
 * file version. The addon checks the sizes again before it maps the libraries.
 * @returns why the bundle is damaged, or null.
 */
function damagedBundleFile(dir: string): string | null {
  let manifest: string;
  try {
    manifest = readFileSync(path.join(dir, 'BUNDLE.files'), 'utf8');
  } catch {
    return null; // a local build without a manifest: the addon checks the libraries' structure
  }
  for (const line of manifest.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 2) continue;
    const [bytes, sha256, name] =
      fields.length >= 3 ? fields : [fields[0], undefined, fields[1]];
    const file = path.join(dir, name!);
    let stat;
    try {
      stat = statSync(file);
    } catch {
      return `${name} is missing`;
    }
    if (stat.size !== Number(bytes)) {
      return `${name} is not the size the bundle recorded`;
    }
    if (!sha256) continue;
    const key = `${file}\0${stat.size}\0${stat.mtimeMs}\0${sha256}`;
    if (verifiedBundleFiles.has(key)) continue;
    if (
      createHash('sha256').update(readFileSync(file)).digest('hex') !== sha256
    ) {
      return `${name} does not match its SHA-256 in BUNDLE.files`;
    }
    verifiedBundleFiles.add(key);
  }
  return null;
}

let exitHook: (() => void) | undefined;

/** Loads the addon into this thread (each worker_thread loads its own instance; the addon is context-aware). */
export function loadAddon(): NativeAddon {
  const support = nativeSupport();
  if (!support.supported) throw new Error(support.reason);
  try {
    const addon = createRequire(import.meta.url)(
      support.addonPath!,
    ) as NativeAddon;
    if (isMainThread && !exitHook) {
      // Here, not only in the addon's C exit handler: Windows has ended the writer thread by then, mid-write.
      // process.exit() runs no environment cleanup either, and localStorage changes of the last moment were lost.
      exitHook = () => {
        addon.flushStorage();
        addon.stopShaderCacheWriter();
      };
      process.once('exit', exitHook);
    }
    return addon;
  } catch (error) {
    // Windows without the Visual C++ Redistributable: say so instead of the loader's "module could not be found".
    throw vcRuntimeLoadError(error, support.addonPath!) ?? error;
  }
}

/** The files a host loads. Throws when the addon or the preludes are missing, with the command that builds them. */
export function resolveNativeArtifacts(): NativeArtifacts {
  const support = nativeSupport();
  if (!support.supported) throw new Error(support.reason);
  const preludes = preludesModule().preludeManifest();
  const addon = loadAddon();
  return {
    addonPath: support.addonPath!,
    addonVersion: addon.version,
    bootstrapPath: preludes.bootstrap,
    pagePreludes: preludes.page,
    workerPreludes: preludes.worker,
    canvas2dFontDir: preludes.canvas2dFontDir,
    angleDir: support.angleDir!,
  };
}
