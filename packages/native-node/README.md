# @iwer/native-node

**EXPERIMENTAL.** The [@iwer/native](../native) runtime modules as one Node addon, for headless hosts that run web
apps without a browser, such as the IWSDK Node runtime (`iwsdk dev up --runtime node`). Linux x64, Windows x64 and
macOS arm64, Node 24.

The addon (`iwn_native.node`) is built from the same C++ sources (`@iwer/native`'s `runtime/`) as the template APK of
`@iwer/native-metavr`, and the JavaScript a host evaluates (the core bootstrap and the web platform preludes) comes from
`@iwer/native/preludes`, the files the APK ships. A fix to either lands once for both. `@iwer/native` itself carries no
APK, so installing this package downloads no headset template.

@iwer/native, @iwer/native-node, @iwer/native-metavr and the `@iwer/angle-<platform>` bundles are released in lockstep
(one version). The preludes call the addon's natives, so at load time (`nativeSupport()`, and through it `loadAddon()`
and `resolveNativeArtifacts()`) this package checks that the installed `@iwer/native` is the version it was built
against, its own, and otherwise reports `@iwer/native-node <v> needs @iwer/native <v> …` with the install command.

| module     | what it provides                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `gl`       | WebGL 2 through the bundled ANGLE (see GL, below), with ImageBitmap uploads                           |
| `image`    | image decode (PNG, JPEG, GIF, BMP via stb_image; WebP via libwebp) and the createImageBitmap pipeline |
| `canvas2d` | the Canvas 2D rasterizer, text (FreeType, HarfBuzz, WOFF2 fonts), drawing image handles directly      |
| `audio`    | the Web Audio graph and decoders (MP3 via dr_mp3, Ogg Vorbis via libvorbis) on a null output device   |
| `storage`  | the durable localStorage file (and the SQLite backend of the opt-in IndexedDB prelude)                |

## Install

```bash
npm install --save-dev @iwer/native-node
```

npm adds the exact `@iwer/native` this version was built with, and this platform's ANGLE bundle as an optional dependency
(`@iwer/angle-<platform>`). To pack it from this repository instead:

```bash
packages/angle/build.sh linux-x64            # or: node packages/angle/fetch-bundle.mjs (a published bundle)
IWN_THIRD_PARTY_DIR=~/iwn-third-party scripts/build-tgz.sh --with-native-node   # repo root; Building, below
npm install --save-dev ./iwer-native-<version>.tgz ./iwer-native-node-<version>.tgz ./iwer-angle-linux-x64-<version>.tgz
```

Three tarballs: this package depends on the exact `@iwer/native` packed with it, which carries the preludes, and
optionally (by `os`/`cpu`) on this platform's ANGLE bundle, `@iwer/angle-<platform>` (GL, below; built from public
sources by `packages/angle/build.sh`). Without `IWN_THIRD_PARTY_DIR`, `build-tgz.sh` packs the prebuild already in
`prebuilds/` for the running Node and fails if there is none. This package holds only
`prebuilds/<platform>-<arch>/node-<abi>/iwn_native.node` files (the Windows addon takes the C/C++ runtime from the
host's Visual C++ Redistributable, so nothing sits next to it; the `prepack` check refuses anything else, an empty directory, or a missing addon for the packing Node), so it runs on the
Node major it was built with. A local build works too, without packing: `IWSDK_NATIVE_NODE_PATH=<this directory>` for
the IWSDK Node runtime, with the bundle package built in place (`packages/angle-<platform>/bundle`).

## Use

```ts
import {
  loadAddon,
  nativeSupport,
  resolveNativeArtifacts,
} from '@iwer/native-node';

const support = nativeSupport(); // { supported, reason? }: platform, Node ABI, addon present
const artifacts = resolveNativeArtifacts(); // addon path + bootstrap + page/worker preludes, absolute paths
const addon = loadAddon();
addon.configure({
  storageDir,
  canvas2dAssetRoot: path.dirname(artifacts.canvas2dFontDir),
});
const natives = addon.install(vmContextGlobal, [
  'image',
  'gl',
  'canvas2d',
  'audio',
  'storage',
]);
```

`install(global, modules)` registers the modules into the `node:vm` realm that owns `global`, exactly as the APK's
core registers them at context creation: every function and object the natives create belongs to that realm.
Registering again in the same isolate retires the previous realm's state (a reload). `gl` and `audio` are
main-thread only; worker realms (one per `worker_threads` thread, the addon is context-aware) take `image` and
`canvas2d`. Completions from background threads (decodes, storage I/O, the audio notifier) run as tasks on the
owning thread's libuv loop, each followed by a microtask checkpoint; an idle addon never keeps a process alive.

Other exports: `performMicrotaskCheckpoint()` (HTML's checkpoint, for hosts that run animation-frame callbacks)
and `stats()` (loop tasks run, queued, keep-alive references).

`test/harness.ts` is a minimal host; `@iwsdk/runtime-node` is the full one.

## Platforms

| platform     | Node | status                                                                                      |
| ------------ | ---- | ------------------------------------------------------------------------------------------- |
| linux-x64    | 24   | supported; WebGL through the bundled ANGLE (Vulkan on lavapipe), no GPU or system GL needed |
| win32-x64    | 24   | supported; ANGLE on D3D11 (the GPU, or WARP, Windows' CPU rasterizer, when there is none)   |
| linux-arm64  | 24   | not built yet                                                                               |
| darwin-arm64 | 24   | supported; ANGLE on Metal (the Mac's GPU; macOS 13 or later)                                |

The addon uses V8's C++ API (and fast API calls), so one build serves one Node ABI. `nativeSupport()` reports a
missing build for the running ABI with the command that makes it, and a missing or incomplete ANGLE bundle with the
files it lacks.

## GL

WebGL renders through [ANGLE](https://chromium.googlesource.com/angle/angle), the GLES implementation browsers use,
from a per-platform package, `@iwer/angle-<platform>` ([packages/angle](../angle/README.md)): an optional dependency
installed on its platform only, built from public upstream sources. Windows and macOS render with the host's own D3D11
or Metal driver. On Linux nothing is taken from the system, so rendering is the same on every host: the bundle is ANGLE's
Vulkan backend on lavapipe, Mesa's CPU Vulkan driver, with its own Vulkan loader (mostly lavapipe's LLVM):

| file                                    | what                                    |
| --------------------------------------- | --------------------------------------- |
| `libEGL_angle.so`, `libGLESv2_angle.so` | ANGLE (ES 3.1 contexts, Vulkan backend) |
| `libvulkan.so.1`                        | Khronos Vulkan loader                   |
| `libvulkan_lvp.so`, `lvp_icd.json`      | lavapipe, the only ICD the loader sees  |
| `BUNDLE.txt`, `THIRD_PARTY.json`        | pinned sources, license inventory       |
| `BUNDLE.files`, `licenses/`             | sizes and hashes, license texts         |

On Windows the bundle is ANGLE's D3D11 backend (`libEGL_angle.dll`, `libGLESv2_angle.dll`; the HLSL compiler,
`d3dcompiler_47.dll`, ships with Windows 10 and later). It renders on the GPU's D3D11 driver and falls back to WARP,
Windows' D3D11 CPU rasterizer, when there is no usable adapter (a VM or CI runner without a GPU); `IWN_GL_SOFTWARE=1`
forces WARP. Agent-time digests are the same on D3D11, WARP and Linux, and WARP's frame times are close to lavapipe's
(the showcase scene about 200 ms per frame in XR on both), so a GPU-less Windows host develops as a Linux one does.
The addon and the ANGLE DLLs link the Microsoft C/C++ runtime dynamically (`/MD`): they import `vcruntime140.dll`,
`vcruntime140_1.dll` and `msvcp140.dll`, which the
[Microsoft Visual C++ Redistributable](https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist) installs
(most Windows machines have it; Visual Studio, Node's native build tools and many applications install it), and the
UCRT (`api-ms-win-crt-*`), which is part of Windows 10 and later. No Microsoft runtime DLL ships in these packages.
Without the Redistributable, loading the addon throws a `VcRuntimeMissingError` (`code: 'vc_runtime_missing'`, the
`missingDlls`, and `install`: `winget install --id Microsoft.VCRedist.2015+.x64 -e --accept-package-agreements
--accept-source-agreements`, or without winget Microsoft's installer from `https://aka.ms/vs/17/release/vc_redist.x64.exe`
run with `/install /quiet /norestart`). Both install per machine, so Windows shows an administrator (UAC) prompt the
person at the machine must approve; no restart is needed afterwards. The IWSDK CLI reports it as `runtime_unavailable`
with `reason: vc_runtime_missing` and these commands.
The addon raises the process's timer resolution to 1 ms (as Chromium does), so the 60 Hz frame phase is not rounded
to Windows' default 15.6 ms ticks. Two differences from Linux an app developer can see: the D3D HLSL compiler's
warnings (`warning X4122`, `X3081`, ...) appear in three.js' program info log as they do in Chromium on Windows, and
with a cold shader cache a large shader's first compile runs on the page thread (Chromium compiles in its GPU
process); the shader cache below makes it a one-time cost.

Agent time on Windows is file-system bound (Vite reads and transforms each module of `@iwsdk/core` on a cold dev
server): about 1.4x Linux on the test machines. A project on a [Dev Drive](https://learn.microsoft.com/windows/dev-drive/)
(ReFS, Defender's performance mode), or a Microsoft Defender exclusion for the project and its `node_modules`, cuts
most of the difference; the managed profiles and the shader cache live under `%TEMP%`.

On D3D11 (GPU and WARP alike) the WebGL conformance subset has known failures of ANGLE's D3D11 backend at the pinned
commit, excluded with their reasons (`d3d11:` in `../native/web/webgl/cts/subset.txt`), none in a feature IWSDK uses:

- **A loop condition with an assignment side effect computes a wrong value, without an error**
  (`tricky-loop-conditions`), for example `for (...; (x = f()) > 0; ...)`. Keep assignments out of loop conditions in
  shaders that must run on Windows.
- `texture()` with a bias selects a level off by one on some samplers (`texture-bias`).
- Rendering to a layer of a 3D texture with a depth renderbuffer is `FRAMEBUFFER_UNSUPPORTED`; layered rendering of
  2D-array/3D textures fails (`framebuffer-render-to-layer*`).
- ETC2 (`WEBGL_compressed_texture_etc`) and S3TC are exposed, ETC1, BPTC (BC7) and ASTC are not
  (`required-extensions` wants ETC1 alongside ETC2); three.js' KTX2 loader then transcodes to ETC2 or BC3.
- NVIDIA's D3D11 driver: a non-zero base level of a 3D or texStorage2D texture (`d3d11-gpu:`, two pages); WARP:
  occlusion queries time out in the test and sRGB linear blits differ by more than its tolerance (`warp:`, two pages).

On macOS (Apple Silicon, macOS 13 or later) the bundle is ANGLE's Metal backend (`libEGL_angle.dylib`,
`libGLESv2_angle.dylib`, about 4.5 MB): it renders on the Mac's GPU, and needs nothing installed (Metal ships with
macOS). There is no CPU fallback, because every Mac macOS 13 runs on has a Metal GPU, virtual machines included (they
get Apple's paravirtual one); `IWN_GL_SOFTWARE=1` reports that instead of rendering differently. Agent-time digests are
the same as on Linux. The contexts are ES 3.0 (as on D3D11), so WebGL draw validation does not see the program's
fragment output types: a draw whose colour buffer type does not match the shader's output renders instead of failing
with `INVALID_OPERATION` (three conformance pages). ANGLE compiles shaders on worker threads; the addon runs them on
its own threads with a 64 MB stack (macOS gives a thread 512 KB, which ANGLE's GLSL translator overflowed on deep
shaders).

Every context is created with robust buffer access (WebGL requires safe out-of-range fetches). Hosts pass the
bundle to `configure()` as `glAngleDir` (`resolveNativeArtifacts().angleDir`); `IWN_ANGLE_DIR` points the addon at
another bundle (development builds). When the package is missing or its bundle incomplete, `configure()` throws
`WebGL is unavailable: …` naming what is missing, and `nativeSupport()` reports the same before loading. A file
whose size differs from `BUNDLE.files` (an interrupted copy or install; without the manifest, an ELF file cut short)
is reported as a damaged bundle to reinstall, instead of crashing when it is mapped.

Compiled shaders are cached on disk when the host passes `glShaderCacheDir` to `configure()`: ANGLE's program cache
(`iwn-gl-blobs.bin`, keyed by the addon version, the backend and the bundle's file hashes) and, on Linux, lavapipe's Mesa shader cache in
`<glShaderCacheDir>/mesa` (keyed by the driver's build id; `MESA_SHADER_CACHE_DIR` overrides the location). Both are
safe to share between concurrent processes and are invalidated by a different build, so a reload or a new session
skips shader compilation. The IWSDK Node runtime passes a per-user cache directory (`IWSDK_GL_CACHE_DIR`).

localStorage is one file per `storageDir` (`iwn/local-storage.kv`) and belongs to one process at a time: two processes
that use the same `storageDir` overwrite each other's changes. Give each session a directory of its own, as the IWSDK
Node runtime does.

Known differences from WebGL in Chromium, none of which IWSDK or its examples rely on: ANGLE here accepts a shader
local that redeclares a function parameter (ESSL forbids it); the WebGL 2 contexts expose no
`EXT_disjoint_timer_query_webgl2`, `WEBGL_clip_cull_distance` or `WEBGL_compressed_texture_astc` (three.js' KTX2
loader then transcodes to ETC2 or BC7); some limits are lower than a desktop GPU's (for example 4 separate
transform-feedback components, 60 combined uniform blocks).

## Building

Needs CMake ≥ 3.22, Ninja, a C++20 compiler (Windows: clang-cl, in a Visual Studio 2022 x64 developer environment;
the C/C++ runtime is linked dynamically, `/MD`), an ANGLE bundle for its EGL/GLES headers (`include/`; this platform's
`packages/angle-<platform>/bundle`, or `IWN_ANGLE_DIR`), the headers of the Node that will load the addon (official Node builds ship them under `<prefix>/include/node`; on
Windows `scripts/build.mjs` downloads them and `node.lib` from nodejs.org, as node-gyp does, unless
`IWN_NODE_HEADERS_DIR` and `IWN_NODE_LIB` name local copies), and the third-party sources below, one directory each
under `IWN_THIRD_PARTY_DIR`:

| directory   | project                  | version                 |
| ----------- | ------------------------ | ----------------------- |
| `freetype`  | FreeType                 | 2.14.2                  |
| `harfbuzz`  | HarfBuzz                 | as in THIRD_PARTY.md    |
| `brotli`    | Brotli                   | as in THIRD_PARTY.md    |
| `stb`       | nothings/stb             | as in THIRD_PARTY.md    |
| `libwebp`   | libwebp                  | 1.4.0                   |
| `libogg`    | libogg                   | 1.3.5                   |
| `libvorbis` | xiph/vorbis              | main @ 2d79800b         |
| `dr_libs`   | mackron/dr_libs (dr_mp3) | fa931f32 (dr_mp3 0.7.3) |
| `sqlite`    | SQLite amalgamation      | 3.53.2                  |
| `zlib`      | zlib (Windows only)      | 1.3.1                   |

Upstream URLs and licenses are in [../native/THIRD_PARTY.md](../native/THIRD_PARTY.md); `scripts/fetch-third-party.sh <dir>`
downloads them at the pinned versions.

The package hands hosts the page preludes that `@iwer/native` builds (`web/*/dist/*.min.js`, through
`@iwer/native/preludes`), so build `@iwer/native` first: `pnpm build:all` at the repository root, or
`pnpm --filter @iwer/native run build`.

The ANGLE bundle: `packages/angle/build.sh <platform>` builds it from public upstream sources (ANGLE, and on Linux
lavapipe, LLVM and the Vulkan loader, all at the commits `packages/angle/pins.env` pins) into
`packages/angle-<platform>/bundle`, or `node packages/angle/fetch-bundle.mjs` installs a published one;
see [packages/angle](../angle/README.md).

```bash
pnpm --filter @iwer/native run build                                # the preludes (or pnpm build:all)
scripts/fetch-third-party.sh ~/iwn-third-party                      # downloads the pinned versions
packages/angle/build.sh linux-x64                                   # from the repository root (or fetch-bundle.mjs)
IWN_THIRD_PARTY_DIR=~/iwn-third-party pnpm --filter @iwer/native-node run build
pnpm --filter @iwer/native-node test
```

`scripts/build.mjs` configures and builds with Ninja (at most 16 jobs), then copies the addon to
`prebuilds/<platform>-<arch>/node-<abi>/iwn_native.node`, where the package looks for it. `IWER_NATIVE_NODE_ADDON` points
the package at another build. The V8 build flags (pointer compression, sandbox) are read from the running Node's
`process.config`, never assumed.

### V8 versions

The modules are written against V8 15.5 (the APK's prebuilt V8); Node 24 has V8 13.6. The differences (tagged
internal fields, `String::Write*` signatures, `ExternalMemoryAccounter`, `v8-fast-api-calls.h`) are absorbed in one
place, `../native/runtime/v8compat/` (`iwn/v8_compat.h`), which accepts exactly the V8 lines it was verified
against and rejects any other at compile time.

### Continuous integration

`.github/workflows/test.yml` (job `native-node`) builds the addon on ubuntu-latest and windows-2022 (clang-cl, static
runtime) from the upstream sources (`scripts/fetch-third-party.sh`, the same pinned versions) on each platform's
published ANGLE bundle (`packages/angle/release.json` pins it by SHA-256, so forks run the job too; until one is
published the platform is skipped with a warning), runs `pnpm test` and the WebGL conformance subset (`pnpm test:cts`,
below; on Windows on WARP, `IWN_GL_SOFTWARE=1`, as the runner has no GPU), packs `@iwer/native` and this package (the prepack check above runs), and uploads the two
tarballs (and the bundle package's), `prebuilds/` and the CTS report as build artifacts. The matrix has one entry per supported Node major (24
today).

### Releases

The package is released in lockstep with `@iwer/native` and the three `@iwer/angle-*` packages. The binaries of a release come
from one run of the "ANGLE bundles" workflow (`.github/workflows/angle-bundles.yml`), never from a developer's machine:

1. Land the version bump: the addon contains the version number, so the run has to be on that commit or on one with the same
   native sources and version.
2. Dispatch "ANGLE bundles" on `main`. Each platform's `native-node` job builds and tests the addon on that run's bundle and
   then writes `release-record.json` (version, a hash of the sources, SHA-256 of the addon and the bundle) into its artifact.
   The job summaries print the SHA-256 lines.
3. Download the six artifacts, unpack each into a folder of its name, and save the SHA-256 lines from the run's page in a file.
4. `node packages/native-node/scripts/release-files.mjs stage <folder> --sums <file>` checks that the files are the ones the
   run's page lists, all from one run, and built from this checkout's sources and version, then puts them into
   `packages/native-node/prebuilds` and `packages/angle-<platform>/bundle`.
5. `pnpm release` publishes. Without staged binaries it stops before publishing anything, and `prepublishOnly` checks again for
   each package. Both refuse a file in those folders that was changed, added or removed after `stage`, also the addon of another
   platform. When packing tarballs instead, run `pnpm --filter @iwer/native-node run release:ready` first.

linux-arm64 would be the next matrix row (it needs an arm64 runner).

Consumers: `@iwsdk/runtime-node` finds this package in the app's own dependencies (or `IWSDK_NATIVE_NODE_PATH` for a
local build). It is `os`/`cpu` restricted to the supported platforms, so where it cannot run the IWSDK runtime selection falls back
to Chromium with the reason.

## WebGL conformance

`pnpm test:cts` runs the GL-CTS-1 subset of the Khronos WebGL conformance suite
(`../native/web/webgl/cts/subset.txt`, fetched by `../native/web/webgl/cts/fetch-cts.sh`) against this addon's gl
natives on the bundled ANGLE, and fails on any failing page. On Linux: WebGL 2 pass 838
passed, 0 failed; WebGL 1 pass 485 passed, 0 failed; 219 pages excluded by the subset with their reasons. On Windows
the D3D11 known failures above are excluded too (`d3d11:`, `d3d11-gpu:`, `warp:` entries).

## Tests

`pnpm test` runs `test/addon.test.ts` against the built addon: WebGL 2 through the bundled ANGLE (and that no system
GL is loaded), clear errors for an incomplete bundle, WebP decoded into an
ImageBitmap and uploaded to a texture, Canvas 2D text with the bundled fonts, Web Audio decode of MP3 and Ogg Vorbis,
and localStorage durable across processes. It skips, saying why, when the addon is not built.

## License

MIT. Third-party notices: [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) (the native libraries compiled into
the addon; see ../native/THIRD_PARTY.md for each component). The ANGLE bundle packages carry their own inventory
(`bundle/THIRD_PARTY.json`) and license texts (`bundle/licenses/`).
