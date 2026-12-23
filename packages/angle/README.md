# ANGLE bundles

The GL that `@iwer/native-node` renders WebGL with, one npm package per platform, built from public upstream
sources by one script:

| package                    | contents                                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `@iwer/angle-linux-x64`    | ANGLE (Vulkan backend, headless), lavapipe (Mesa's CPU Vulkan driver) on a static LLVM, the Khronos Vulkan loader |
| `@iwer/angle-win32-x64`    | ANGLE (D3D11 backend; WARP when there is no GPU)                                                                  |
| `@iwer/angle-darwin-arm64` | ANGLE (Metal backend)                                                                                             |

`@iwer/native-node` lists the packages as optional dependencies selected by `os`/`cpu`, so a host installs only its
own, and passes the installed package's `bundle/` to the addon. `IWN_ANGLE_DIR` points it at another bundle.

## What a bundle holds

- The runtime libraries (`libEGL_angle`, `libGLESv2_angle`; on Linux also `libvulkan.so.1`, `libvulkan_lvp.so`,
  `lvp_icd.json`). Linux: stripped, build ids kept, `NEEDED` only glibc, libstdc++, libgcc_s and zlib (checked by
  the script); the floor is that of the build host (glibc 2.34 and GLIBCXX 3.4.29 when built on CentOS Stream 9,
  2.35 on the CI's Ubuntu 22.04), the same as the addon's. The Vulkan loader looks for configuration only under
  /etc (built with `SYSCONFDIR=/etc`), and the addon disables every Vulkan layer. Windows: the dynamic C runtime (`/MD`):
  the DLLs import `vcruntime140.dll` and `vcruntime140_1.dll` from the host's Visual C++ Redistributable and the UCRT that is part of Windows,
  and no Microsoft runtime DLL ships. Chromium's build picks the static runtime for every non-component build with no
  gn arg to change it, so build.sh (`win_dynamic_crt`) makes its `default_crt` config select Chromium's own
  `dynamic_crt` config (the one component builds use); a component build would also turn libc++, Abseil and zlib into
  DLLs of their own. The build fails if any ninja file still compiles with `/MT`. `check-bundle.mjs` (prepack) refuses
  a win32 bundle with any DLL besides ANGLE's two, and an inventory with a GPL or LGPL component, or, for win32, any
  GPL or LGPL license or notice other than the Bison parser exception of ANGLE's three generated parsers. The
  current win32 bundle is an interim verification build of the pinned sources (see "Interim Windows build").
- `BUNDLE.files`: `<bytes> <sha256> <name>` per runtime file. `@iwer/native-node`'s support check (run before the
  Node runtime starts) verifies sizes and SHA-256s, once per process and file version: about 90 ms for the Linux
  bundle, 8 ms on Windows, 6 ms on macOS. The addon checks the sizes again before it maps the libraries (a
  truncated copy is reported as a damaged install instead of a crash) and makes the hashes part of its shader-cache
  key. `check-bundle.mjs` (prepack) verifies the hashes too.
- `BUNDLE.txt`: the pinned commits and the toolchains.
- `include/`: the Khronos EGL/GLES headers the addon compiles against.
- `THIRD_PARTY.json` and `licenses/`: see Licenses.

## Building

```bash
packages/angle/build.sh linux-x64          # into packages/angle-linux-x64/bundle (about 15 GB of work space)
```

`pins.env` pins every source by commit: ANGLE (and through its `DEPS`, everything ANGLE compiles in), `depot_tools`,
Mesa, LLVM, Vulkan-Headers, Vulkan-Loader, meson and Mesa's Python modules (CIPD wheels). Upstream URLs are the
defaults; `IWN_<NAME>_GIT` points one at a mirror (the pins are commits, so mirrors resolve them the same way).
Needs git and python3, and per platform: Linux cmake, ninja, gcc 11+ or clang, bison, flex and zlib headers;
Windows Visual Studio 2022 with a Windows SDK and its Debugging Tools, and Git Bash; macOS Xcode.

The pinned ANGLE expects Windows SDK 10.0.28000 (its `build/vs_toolchain.py`) and that SDK's newest `NTDDI_*` constant.
On a Windows host build.sh builds with the newest SDK installed (or `IWN_WIN_SDK_VERSION`): it points the pin's two
`SDK_VERSION` constants at it and, when the SDK lacks the constant `build/config/win/BUILD.gn` names, uses the SDK's
newest one; BUNDLE.txt records both. Those constants only gate declarations; the bundle uses D3D11 and DXGI as on any
SDK. ANGLE reports its commit (`ANGLE_UPSTREAM_HASH`, from pins.env) in GL_VERSION also without a git checkout.

ANGLE builds with Chromium's prebuilt clang, which gclient downloads from storage.googleapis.com. A host that cannot
reach it builds with a clang from CIPD instead: `IWN_CLANG_CIPD=$CLANG_CIPD_LINUX` (pins.env), or `IWN_CLANG_DIR` for a
local toolchain. Behind a proxy that blocks `depot_tools`' Python package index, set
`VPYTHON_BYPASS="manually managed python not supported by chrome operations"`.

A Mac that has only the CommandLineTools, or that blocks downloaded binaries (gn, CIPD's clang), builds darwin-arm64
in three steps with `IWN_DARWIN_SPLIT` (details in build.sh's header comment). gn runs on Linux, and the Mac compiles
with Apple clang from the CommandLineTools and Homebrew's ninja:

```bash
# the Mac: sync the pinned sources (no CIPD/GCS deps, no hooks) and pack gn's inputs into $IWN_ANGLE_WORK/darwin-gnfiles.tgz
IWN_ANGLE_WORK=$HOME/angle-work IWN_DARWIN_SPLIT=sync packages/angle/build.sh darwin-arm64
# Linux, with darwin-gnfiles.tgz copied into its IWN_ANGLE_WORK, and the Mac's facts (xcrun --show-sdk-version etc.)
IWN_DARWIN_SPLIT=gn IWN_MAC_WORK=/Users/me/angle-work IWN_MAC_SDK_VERSION=27.2 IWN_MAC_SDK_BUILD=26B118 \
  IWN_MAC_OS_BUILD=26B131 IWN_MAC_SDK_PATH=/Library/Developer/CommandLineTools/SDKs/MacOSX27.2.sdk \
  packages/angle/build.sh darwin-arm64
# the Mac, with darwin-ninja.tgz copied back into $IWN_ANGLE_WORK: ninja, then the usual layout and inventory
IWN_ANGLE_WORK=$HOME/angle-work IWN_DARWIN_SPLIT=build packages/angle/build.sh darwin-arm64
```

The Metal internal shaders then compile at run time (the CommandLineTools have no `metal`). The current darwin bundle
was built this way; its dylibs are bit-identical to the earlier hand-run build's. Both the one-host and
the split build compile with `-MD`, not Chromium's `-MMD`, so the dependency log also lists system headers (libc++
comes in with `-isystem`). That makes the inventory's header scan the same on every platform.

### Interim Windows build

The release build of win32-x64 is build.sh on the CI's Windows runner (Visual Studio installed). Until that has run,
the win32 bundle comes from an **interim verification build** on a Windows host without Visual Studio, Git Bash
or access to Chromium's storage. **It is an interim local build with MSVC 14.44 and the Windows SDK 10.0.26100; the
release build comes from the GitHub workflow.**
The sources are the same pins; the steps are build.sh's, run by hand-portable scripts in `win/`:

1. On Linux: the pinned checkout (build.sh's `sync_angle`; `target_os=["win"]` only adds `buildtools/win` and
   `tools/win`), plus the Windows binaries its hooks would fetch, from CIPD: `gn/gn/windows-amd64` (DEPS revision),
   `infra/3pp/tools/ninja/windows-amd64`, `infra/3pp/tools/cpython3/windows-amd64` into `third_party/cpython3/host`,
   and a Windows clang, `fuchsia/third_party/clang/windows-amd64` at `pins.env`'s `CLANG_CIPD_LINUX` revision.
2. `win/package-toolchain.py --msvc <VC/Tools/MSVC/ver> --sdk <SDK> --debuggers <SDK Debuggers> --host-root <path>`
   lays MSVC and the SDK out as depot_tools' packaged toolchain (SetEnv JSON and .cmd, runtime and debugger DLLs the
   build copies into its out directory). The pin expects SDK 10.0.28000; with 10.0.26100, `--alias-ntddi
WIN11_BR=WIN11_GE` defines the one constant it lacks.
3. `IWN_GN_ARGS_ONLY=1 IWN_CLANG_DIR=<clang on the host, F:/...> IWN_CLANG_VERSION=<lib/clang version> build.sh
win32-x64 > args.gn`: build.sh's own gn args (clang-cl with ANGLE's libc++, as CI builds).
4. On the Windows host: `win/build-interim.ps1 -Checkout ... -Toolchain ... -Clang ... -ArgsFile args.gn -Package
packages/angle -Out bundle` writes `build/win_toolchain.json`, stands in `win/rc_shim.c` (over llvm-rc) for the
   hermetic `rc.exe` the build downloads from storage.googleapis.com, runs gn and ninja, and lays the bundle out with
   `inventory.py` as build.sh does. BUNDLE.txt records the toolchain and says the bundle is interim.

The win32 native-node prebuild is built by native-node's own CMake (`scripts/build.mjs`, clang-cl, dynamic runtime `/MD`),
as the CI's windows-2022 job builds it; the current one was built on the same host, with the same toolchain.

CI (`.github/workflows/angle-bundles.yml`) builds the three bundles and publishes them as GitHub release assets;
`release.json` pins each by URL and SHA-256, and `node packages/angle/fetch-bundle.mjs [platform]` installs a
published one into `packages/angle-<platform>/bundle` (the native-node CI job does). `check-bundle.mjs` is the
packages' prepack check.

## Publishing

The order that keeps CI green: (1) land this with `release.json` empty (the native-node CI job warns and skips);
(2) dispatch "ANGLE bundles" with `release: true` (on a fork first for a dry run: it needs no secrets); it builds the
three bundles, builds and tests the native-node addon against them on each platform (its tests, an install of the packed
tarballs into an empty folder, and the WebGL conformance subset; artifacts `native-node-<platform>`), and publishes the release `angle-bundle-v<BUNDLE_VERSION>` with each bundle that built (one platform's
failure does not hold back the others; a re-run adds the missing one to the same release and keeps the published ones as they are), and its job summary
prints the `release.json` entries; (3) commit those URLs and SHA-256s to `release.json`, after which the native-node job runs
on the published linux-x64 bundle and fails if it cannot. Publishing the `@iwer/angle-*` packages to npm (now
`private`) is the follow-up: a job that packs each platform's package from its released bundle.

Dry run on a fork, before the first release:

1. Fork the repository; Actions need no secrets. Dispatch "ANGLE bundles" with `release: false` first. GitHub offers
   the dispatch button only for workflows on the fork's default branch, so push there. This one run covers every
   platform's bundle, addon, tests and clean install.
2. linux-x64: the job runs about an hour; check the uploaded artifact with `node packages/angle/check-bundle.mjs
linux-x64 <dir>` and its THIRD_PARTY.json (ANGLE, Abseil, libc++, zlib, Zstandard, xxHash, Mesa, LLVM, the loader).
3. win32-x64: the "Windows SDK" step lists the runner's SDKs; build.sh's log says which it built with and whether it
   adapted the pin's SDK constants (also in BUNDLE.txt). Line endings: `.gitattributes` keeps build.sh and pins.env LF
   (the job also turns off `core.autocrlf`); a CRLF checkout fails at once on `set -euo pipefail`. The artifact's
   DLLs must import only system DLLs and the dynamic runtime (`dumpbin /dependents`: KERNEL32, USER32, dxgi,
   VCRUNTIME140, api-ms-win-crt-\*, api-ms-win-core-\*), and no runtime DLL may sit beside them; GL_VERSION names
   the pinned commit. THIRD_PARTY.json must list ANGLE with its compiled files, the dynamic Visual C++ runtime entry
   (not redistributed) and compiler-rt; inventory.py and check-bundle.mjs fail when the source list is empty or a core component is
   missing.
   Git Bash specifics to watch on that first run: `python3` must run there (build.sh falls back to `python`;
   `IWN_PYTHON` names another), depot_tools' `gclient` and `autoninja` run from bash, and the compiler-rt entry of
   THIRD_PARTY.json names Chromium clang's version (from its `clang-cl --version`), not "(the build's clang)".
4. darwin-arm64: the Metal toolchain step may warn (shaders then compile at run time); check-bundle as above.
5. Dispatch again with `release: true`, copy the job summary's entries into `release.json` on the fork, and let the
   native-node job (Linux and Windows) run on the published bundles: `pnpm test` and `pnpm test:cts` must pass.
6. Replace the interim win32 bundle and prebuild with the workflow's (the package description and BUNDLE.txt say
   interim until then).

Lockfiles: until the `@iwer/angle-*` packages are on a registry, npm records the other platforms' optional entries
without a version, `resolved` or `integrity`, so a lockfile written on one OS installs no ANGLE package on another
(the Node runtime then says `@iwer/angle-<platform> is not installed`). Until then, install the platform's tarball on
each OS (or regenerate the lockfile there); after publishing, a lockfile lists all three and `npm ci` picks the host's.

## Licenses

`inventory.py` (run by the build) attributes every source file compiled into a shipped library to a component and
scans it and every header it includes for its license notice. It writes `THIRD_PARTY.json`: per component the name,
version, SPDX license and source URL, the number of compiled files, the license text in `licenses/`, and every file
whose notice is not MIT, BSD, Apache-2.0, Zlib, ISC or BSL-1.0, for a human to check. The build fails when a
compiled file belongs to no known component, or carries a GPL, LGPL or SGI Free Software License B notice.
