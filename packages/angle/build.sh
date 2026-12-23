#!/usr/bin/env bash
# Builds the ANGLE bundle of one platform from public upstream sources (pins.env) into the layout the
# @iwer/angle-<platform> package ships:
#
#   packages/angle/build.sh <linux-x64|win32-x64|darwin-arm64> [out dir]   (default: packages/angle-<platform>/bundle)
#
#   linux-x64     libEGL_angle.so, libGLESv2_angle.so (Vulkan backend, headless), libvulkan.so.1 (Khronos loader),
#                 libvulkan_lvp.so + lvp_icd.json (lavapipe on a static LLVM, Mesa's on-disk shader cache built in)
#   win32-x64     libEGL_angle.dll, libGLESv2_angle.dll (D3D11 backend; dynamic C runtime (/MD), which the Visual C++
#                 Redistributable provides: nothing else to ship)
#   darwin-arm64  libEGL_angle.dylib, libGLESv2_angle.dylib (Metal backend)
#
# plus BUNDLE.txt (pins and toolchains), BUNDLE.files ("<bytes> <sha256> <name>" per runtime file: the addon checks
# sizes before loading and keys its shader cache by the hashes), include/ (the EGL/GLES headers to compile against),
# THIRD_PARTY.json (component, version, SPDX license,
# source URL of everything compiled into the shipped files) and licenses/ (their license texts).
#
# Needs git, python3 and, per platform: Linux cmake, ninja, a C/C++ compiler (gcc 11+ or clang), bison, flex and
# zlib headers; Windows Visual Studio 2022 with the Windows SDK (the GitHub windows runner has them); macOS Xcode.
# Sources are fetched as shallow clones of the pinned commits into IWN_ANGLE_WORK (default packages/angle/.work).
# linux-x64 takes about 15 GB of work space and, at 16 jobs, about 15 min once the sources are fetched (LLVM is most).
#
# Environment:
#   IWN_ANGLE_WORK        work directory (sources, builds; about 15 GB for linux-x64)
#   IWN_JOBS              build parallelism (default: CPUs, at most 16)
#   IWN_<NAME>_GIT        mirror URL for a pinned repository (ANGLE, DEPOT_TOOLS, MESA, LLVM, VULKAN_HEADERS,
#                         VULKAN_LOADER, MESON), e.g. IWN_LLVM_GIT=https://chromium.googlesource.com/external/github.com/llvm/llvm-project
#   IWN_CLANG_DIR         a local clang toolchain (bin/clang, clang++, lld, llvm-ar) for ANGLE instead of the prebuilt
#                         Chromium clang that gclient downloads from storage.googleapis.com, for hosts that cannot reach
#                         it; IWN_CLANG_CIPD=<package>@<version> installs one from CIPD into the work directory
#                         (pins.env CLANG_CIPD_* are tested values)
#   IWN_DARWIN_SPLIT      darwin-arm64 on a Mac that cannot run downloaded binaries: sync | gn | build (see below)
#   IWN_GN_ARGS_ONLY      1: print the ANGLE gn args and exit (win32-x64: no sync; for win/build-interim.ps1)
#   IWN_CLANG_VERSION     clang_version for a local clang (IWN_CLANG_DIR) whose lib/clang/<version> differs
#   VPYTHON_BYPASS        depot_tools' knob for hosts that cannot reach its Python package index (gclient then runs on
#                         the system python3)
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=pins.env
. "$here/pins.env"
platform=${1:?usage: build.sh <linux-x64|win32-x64|darwin-arm64> [out dir]}
case "$platform" in linux-x64 | win32-x64 | darwin-arm64) ;; *) echo "build.sh: unknown platform $platform" >&2; exit 64 ;; esac
out=${2:-$here/../angle-$platform/bundle}
if [ "${IWN_DARWIN_SPLIT:-}" = sync ] || [ "${IWN_DARWIN_SPLIT:-}" = gn ] || [ "${IWN_GN_ARGS_ONLY:-}" = 1 ]; then
  out=/nonexistent # these steps write into IWN_ANGLE_WORK only (or nothing)
else
  mkdir -p "$out"
  out=$(cd "$out" && pwd)
fi
work=${IWN_ANGLE_WORK:-$here/.work}
mkdir -p "$work"
work=$(cd "$work" && pwd)
cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 8)
jobs=${IWN_JOBS:-$((cpus > 16 ? 16 : cpus))}
for name in ANGLE DEPOT_TOOLS MESA LLVM VULKAN_HEADERS VULKAN_LOADER MESON; do
  override="IWN_${name}_GIT"
  if [ -n "${!override:-}" ]; then printf -v "${name}_GIT" '%s' "${!override}"; fi
done
log() { printf '[build.sh %s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
# The Python that runs inventory.py and lastchange.py: python3, or python where only that runs (Windows images: under
# Git Bash, python3 may be missing or the Store alias). IWN_PYTHON overrides.
python=${IWN_PYTHON:-python3}
if ! "$python" -c '' 2> /dev/null; then python=python; fi

# Runs a download again when it fails: five times in all, over about two minutes.
retry() {
  local n
  for n in 1 2 3 4; do
    "$@" && return 0
    log "attempt $n failed, trying again: $1 ${2:-}"
    sleep $((n * 12))
  done
  "$@"
}

# On CI (GitHub sets CI=true; its runners guarantee 14 GB): deletes what the rest of the build does not read. Locally it
# stays, so a second run does not download it again.
prune() {
  if [ "${CI:-}" = true ]; then rm -rf "$@"; fi
}

# A shallow clone of one pinned commit (re-used when it is already checked out).
fetch() { # dir url commit
  local dir=$1 url=$2 commit=$3
  [ -d "$dir/.git" ] || git init -q "$dir"
  if [ "$(git -C "$dir" rev-parse -q --verify HEAD 2>/dev/null || true)" != "$commit" ]; then
    log "fetch $url @ $commit"
    retry git -C "$dir" fetch -q --depth 1 "$url" "$commit"
    git -C "$dir" checkout -q --detach FETCH_HEAD
  fi
}

# --- ANGLE (every platform) -----------------------------------------------------------------------------------------

# win32-x64 on a Windows host (Git Bash): the pinned ANGLE's build expects a specific Windows SDK (vs_toolchain.py's
# SDK_VERSION, which setup_toolchain.py hands to vcvarsall.bat) and that SDK's newest NTDDI_* constant
# (build/config/win/BUILD.gn). A host with another SDK (the CI runner's) gets both pointed at the SDK it has, newest by
# default or IWN_WIN_SDK_VERSION, and BUNDLE.txt records it. The bundle uses no API beyond the D3D11 and DXGI it
# always needed; the constants only gate declarations.
win_sdk_for_pin() {
  local a="$work/angle-root/angle"
  local kits="${IWN_WIN_SDK_DIR:-${WindowsSdkDir:-C:\Program Files (x86)\Windows Kits\10}}"
  command -v cygpath > /dev/null && kits=$(cygpath -u "$kits")
  local want have
  want=$(sed -n "s/^SDK_VERSION = '\(.*\)'.*/\1/p" "$a/build/vs_toolchain.py" | tr -d '\r')
  have=${IWN_WIN_SDK_VERSION:-}
  if [ -z "$have" ]; then
    local d
    for d in "$kits"/Include/10.*; do [ -d "$d" ] && printf '%s\n' "${d##*/}"; done > "$work/win-sdks.txt"
    have=$(sort -t. -k1,1n -k2,2n -k3,3n -k4,4n "$work/win-sdks.txt" | tail -1)
  fi
  if [ -z "$have" ] || [ ! -f "$kits/Include/$have/shared/sdkddkver.h" ]; then
    echo "build.sh: no Windows SDK under $kits (set IWN_WIN_SDK_DIR / IWN_WIN_SDK_VERSION)" >&2
    exit 1
  fi
  if [ ! -f "$kits/Debuggers/x64/dbghelp.dll" ]; then
    echo "build.sh: the Windows SDK's Debugging Tools are needed ($kits/Debuggers/x64/dbghelp.dll; the build copies it)" >&2
    exit 1
  fi
  win_sdk_note="Windows SDK $have"
  if [ "$have" != "$want" ]; then
    log "Windows SDK $have installed; the ANGLE pin expects $want: building with $have"
    sed -i "s/^SDK_VERSION = '$want'/SDK_VERSION = '$have'/" "$a/build/vs_toolchain.py" "$a/build/toolchain/win/setup_toolchain.py"
    win_sdk_note+=" (the pin expects $want)"
    local ntddi newest
    ntddi=$(sed -n 's/.*"NTDDI_VERSION=\(NTDDI_[A-Z0-9_]*\)".*/\1/p' "$a/build/config/win/BUILD.gn" | tr -d '\r')
    if ! grep -q "#define $ntddi " "$kits/Include/$have/shared/sdkddkver.h"; then
      newest=$(tr -d '\r' < "$kits/Include/$have/shared/sdkddkver.h" | grep -oE '#define NTDDI_WIN[0-9A-Z_]+ +0x[0-9A-Fa-f]{8}' |
        awk '{print $3, $2}' | sort | tail -1 | cut -d' ' -f2)
      log "$ntddi is not in SDK $have: NTDDI_VERSION=$newest"
      sed -i "s/\"NTDDI_VERSION=$ntddi\"/\"NTDDI_VERSION=$newest\"/" "$a/build/config/win/BUILD.gn"
      win_sdk_note+="; NTDDI_VERSION=$newest instead of $ntddi"
    fi
  fi
  # For the inventory's runtime entries (THIRD_PARTY.json): the SDK, Visual Studio's MSVC and the clang that links
  # compiler-rt (Chromium's prebuilt one, from ANGLE's DEPS, unless IWN_CLANG_DIR named another).
  export IWN_WINSDK_VERSION="Windows SDK $have"
  local clang_cl="$a/third_party/llvm-build/Release+Asserts/bin/clang-cl.exe"
  if [ -z "${IWN_CLANG_VERSION:-}" ] && [ -x "$clang_cl" ]; then
    IWN_CLANG_VERSION_LABEL="$("$clang_cl" --version | head -1 | tr -d '\r') (ANGLE DEPS)"
    export IWN_CLANG_VERSION_LABEL
  fi
  local vswhere="/c/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe" vs
  if [ -x "$vswhere" ]; then
    vs=$("$vswhere" -latest -property installationPath | tr -d '\r')
    command -v cygpath > /dev/null && vs=$(cygpath -u "$vs")
    IWN_MSVC_VERSION="MSVC $(tr -d '\r' < "$vs/VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt" 2> /dev/null)"
    export IWN_MSVC_VERSION
  fi
}

# win32-x64: the dynamic C/C++ runtime (/MD), so no Microsoft runtime code ships in the DLLs (the host's Visual C++
# Redistributable provides vcruntime140.dll, Windows the UCRT). Chromium's build/config/win/BUILD.gn picks the CRT in
# config("default_crt") with no gn arg: the static one for every non-component desktop build. is_component_build=true
# would select the dynamic one too, but would also turn libc++, Abseil, zlib and the rest into DLLs of their own. This
# edit makes default_crt select Chromium's own dynamic_crt config (the one its component builds use) for the
# non-component build, and nothing else; sync_angle undoes it with the SDK edits.
win_dynamic_crt() {
  local gn="$work/angle-root/angle/build/config/win/BUILD.gn" n
  n=$(grep -c 'configs = \[ ":static_crt" \]' "$gn" || true)
  if [ "$n" != 1 ]; then
    echo "build.sh: $gn: expected default_crt to select \":static_crt\" once, found $n (did the pin change?)" >&2
    exit 1
  fi
  sed -i 's/configs = \[ ":static_crt" \]/configs = [ ":dynamic_crt" ]/' "$gn"
  log "dynamic C runtime (/MD): default_crt selects :dynamic_crt"
}

sync_angle() {
  fetch "$work/depot_tools" "$DEPOT_TOOLS_GIT" "$DEPOT_TOOLS_COMMIT"
  export PATH="$work/depot_tools:$PATH" DEPOT_TOOLS_UPDATE=0 DEPOT_TOOLS_METRICS=0
  if [ "$platform" = win32-x64 ]; then
    export DEPOT_TOOLS_WIN_TOOLCHAIN=0 # the installed Visual Studio
    # Every git of this build: ANGLE's checkout has paths over 260 characters, and its files keep their line endings.
    export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.longpaths GIT_CONFIG_VALUE_0=true GIT_CONFIG_KEY_1=core.autocrlf GIT_CONFIG_VALUE_1=false
    # gclient's hooks run "python3" through cmd.exe, which does not see every python3 Git Bash does.
    if ! cmd.exe //c "python3 -c 0" > /dev/null 2>&1; then
      mkdir -p "$work/bin"
      printf '@python %%*\r\n' > "$work/bin/python3.bat"
      export PATH="$work/bin:$PATH"
    fi
  fi
  # win_sdk_for_pin's and win_dynamic_crt's edits from an earlier run, undone so gclient finds the dependency clean
  [ -d "$work/angle-root/angle/build/.git" ] && git -C "$work/angle-root/angle/build" checkout -q -- .
  # A Mac that blocks downloaded binaries (IWN_DARWIN_SPLIT=sync) also blocks the CIPD client depot_tools' vpython3
  # bootstraps itself with: gclient runs on the system python3 there.
  if [ "${IWN_DARWIN_SPLIT:-}" = sync ]; then
    export VPYTHON_BYPASS="${VPYTHON_BYPASS:-manually managed python not supported by chrome operations}"
  fi
  local root="$work/angle-root" clang_dir=${IWN_CLANG_DIR:-}
  mkdir -p "$root"
  if [ -z "$clang_dir" ] && [ -n "${IWN_CLANG_CIPD:-}" ]; then
    clang_dir="$work/clang"
    log "clang from CIPD: $IWN_CLANG_CIPD"
    printf '%s %s\n' "${IWN_CLANG_CIPD%@*}" "${IWN_CLANG_CIPD#*@}" > "$work/clang.ensure"
    cipd ensure -root "$clang_dir" -ensure-file "$work/clang.ensure"
  fi
  # The solution, without ANGLE's OpenCL/Dawn dependencies and the hooks that download what the gn args turn off
  # (enable_rust=false, use_sysroot=false): a custom hook without an action switches the one of that name off.
  local target_os='[]'
  [ "$platform" = win32-x64 ] && target_os='["win"]'
  cat > "$root/.gclient" << EOF
solutions = [{
  "name": "angle",
  "url": "$ANGLE_GIT@$ANGLE_COMMIT",
  "deps_file": "DEPS",
  "managed": False,
  "custom_vars": {"checkout_angle_cl_deps": False, "checkout_angle_dawn_deps": False},
  "custom_hooks": [{"name": "rust"}, {"name": "sysroot_x86"}, {"name": "sysroot_x64"}],
}]
target_os = $target_os
EOF
  # gclient leaves an unmanaged solution's own checkout alone: put it at the pin first.
  fetch "$root/angle" "$ANGLE_GIT" "$ANGLE_COMMIT"
  log "gclient sync (ANGLE $ANGLE_COMMIT)"
  # With a local clang: no hooks (the clang and sysroot downloads) and no storage.googleapis.com dependencies (the
  # prebuilt clang and clang-format, which the build does not use then).
  local hooks=()
  [ -n "$clang_dir" ] && hooks=(--nohooks --ignore-dep-type=gcs)
  # A Mac that cannot run downloaded binaries (IWN_DARWIN_SPLIT): no CIPD/GCS dependencies and no hooks.
  [ "${IWN_DARWIN_SPLIT:-}" = sync ] && hooks=(--nohooks --ignore-dep-type=cipd --ignore-dep-type=gcs)
  # The sync runs gsutil.py many times at once, and the first run installs gsutil under a lock the others wait only
  # 30 seconds for: installed here, before them.
  if [ ${#hooks[@]} = 0 ]; then "$python" "$work/depot_tools/gsutil.py" version >&2 || log "gsutil.py version failed"; fi
  # (macOS /bin/bash 3.2: an empty array expanded under set -u is an error)
  (cd "$root" && retry gclient sync --no-history --shallow -j 8 ${hooks[@]+"${hooks[@]}"})
  if [ -n "$clang_dir" ] || [ "${IWN_DARWIN_SPLIT:-}" = sync ]; then
    # The hooks ANGLE's build needs besides the clang and sysroot downloads.
    (cd "$root/angle" && "$python" build/util/lastchange.py -o build/util/LASTCHANGE &&
      "$python" build/util/lastchange.py -m GPU_LISTS_VERSION --revision-id-only --header gpu/config/gpu_lists_version.h 2> /dev/null || true)
  fi
  # Test suites and SwiftShader's compilers (3 GB); the gn args turn both off.
  prune "$root/angle/third_party/VK-GL-CTS/src" "$root/angle/third_party/SwiftShader/tests" \
    "$root/angle/third_party/SwiftShader/third_party/llvm-16.0" "$root/angle/third_party/SwiftShader/third_party/llvm-10.0"
}

build_angle() {
  local root="$work/angle-root" clang_dir=${IWN_CLANG_DIR:-}
  # The commit ANGLE reports in GL_VERSION ("git hash: ..."), also from a checkout without git (ANGLE's
  # src/commit_id.py reads it; its AOSP rolls use the same variable).
  export ANGLE_UPSTREAM_HASH=$ANGLE_COMMIT
  [ -z "$clang_dir" ] && [ -n "${IWN_CLANG_CIPD:-}" ] && clang_dir="$work/clang"
  local args=(
    'is_debug=false' 'is_component_build=false' 'symbol_level=0' 'treat_warnings_as_errors=false'
    'angle_libs_suffix="_angle"' 'angle_build_tests=false' 'angle_has_frame_capture=false' 'angle_has_histograms=false'
    'angle_enable_gl=false' 'angle_enable_null=false' 'angle_enable_swiftshader=false' 'angle_enable_wgpu=false'
    'angle_enable_essl=false' 'angle_enable_glsl=false'
    'angle_enable_vulkan_validation_layers=false' 'build_angle_deqp_tests=false' 'enable_rust=false'
    'angle_enable_perfetto=false' 'angle_has_astc_encoder=false'
    # ANGLE hands its shader compile/link tasks to the embedder (the addon runs them on threads with a 64 MB stack on
    # every host; ANGLE's own pool gets the OS default stack, 512 KB on macOS, and its translator overflowed it)
    'angle_delegate_workers=true'
    # ANGLE's .gn asks for siso, which writes no .ninja_deps: inventory.py reads the headers from there
    'use_siso=false'
  )
  case "$platform" in
    linux-x64) args+=('target_os="linux"' 'target_cpu="x64"' 'angle_enable_vulkan=true' 'angle_use_x11=false'
      'angle_use_wayland=false' 'angle_vulkan_display_mode="offscreen"' 'use_libpci=false' 'angle_shared_libvulkan=true' 'use_sysroot=false') ;;
    win32-x64) args+=('target_os="win"' 'target_cpu="x64"' 'angle_enable_d3d11=true' 'angle_enable_vulkan=false') ;;
    darwin-arm64) args+=('target_os="mac"' 'target_cpu="arm64"' 'angle_enable_metal=true' 'angle_enable_vulkan=false') ;;
  esac
  if [ -n "$clang_dir" ]; then
    args+=("clang_base_path=\"$clang_dir\"" 'clang_use_chrome_plugins=false' 'use_sysroot=false')
    [ -n "${IWN_CLANG_VERSION:-}" ] && args+=("clang_version=\"$IWN_CLANG_VERSION\"")
  fi
  # IWN_GN_ARGS_ONLY=1: print the args.gn and stop (the Windows interim build, win/build-interim.ps1, runs gn on the
  # Windows host with exactly these).
  if [ "${IWN_GN_ARGS_ONLY:-}" = 1 ]; then
    printf '%s\n' "${args[@]}"
    exit 0
  fi
  local outdir="$root/angle/out/$platform"
  # gn and ninja from ANGLE's DEPS, not depot_tools' wrappers of the same names: those need depot_tools' own Python, which
  # DEPOT_TOOLS_UPDATE=0 leaves out.
  local gn_bin ninja_bin="$root/angle/third_party/ninja/ninja"
  case "$platform" in
    linux-x64) gn_bin="$root/angle/buildtools/linux64/gn" ;;
    win32-x64) gn_bin="$root/angle/buildtools/win/gn.exe" ninja_bin+=.exe ;;
    darwin-arm64) gn_bin="$root/angle/buildtools/mac/gn" ;;
  esac
  if [ "${IWN_DARWIN_SPLIT:-}" = gn ]; then
    gen_darwin_elsewhere "${args[@]}"
    return
  fi
  if [ "${IWN_DARWIN_SPLIT:-}" = build ]; then
    unpack_darwin_ninja "$outdir"
  else
    log "gn gen ${args[*]}"
    # In a file: on Windows, quotes in an argument would not survive the way from Git Bash to gn.exe.
    mkdir -p "$outdir"
    printf '%s\n' "${args[@]}" > "$outdir/args.gn"
    if [ "$platform" = darwin-arm64 ]; then
      # ANGLE compiles its internal Metal shaders during the build, and fails when Xcode has no Metal compiler (a separate
      # download since Xcode 26). Without it they compile at run time, as in the split build below.
      local gni=src/libANGLE/renderer/metal/metal_backend.gni
      git -C "$root/angle" checkout -q -- "$gni" # an earlier run's edit
      if ! { xcrun metal --version && xcrun metallib --version; } > /dev/null 2>&1; then
        log "no Metal compiler: ANGLE's internal shaders compile at run time"
        metal_note="; Metal internal shaders compiled at run time"
        sed 's/^metal_internal_shader_compilation_supported =/metal_internal_shader_compilation_supported = false \&\&/' \
          "$root/angle/$gni" > "$work/metal_backend.gni"
        grep -q '^metal_internal_shader_compilation_supported = false' "$work/metal_backend.gni"
        cp "$work/metal_backend.gni" "$root/angle/$gni"
      fi
    fi
    (cd "$root/angle" && "$gn_bin" gen "$outdir")
    # win32-x64: every compile must use the dynamic CRT (win_dynamic_crt); a /MT left anywhere would link the static
    # runtime into the DLLs again.
    if [ "$platform" = win32-x64 ] && grep -rlE --include='*.ninja' -e '(^| )/MTd?( |$)' "$outdir" > "$work/mt-ninja.txt"; then
      echo "build.sh: these ninja files still compile with the static CRT (/MT):" >&2
      head "$work/mt-ninja.txt" >&2
      exit 1
    fi
    # Full header dependencies, as on Linux (Chromium's Apple toolchain uses -MMD, which leaves out the headers found
    # through -isystem, libc++'s among them): inventory.py reads them from the deps log.
    if [ "$platform" = darwin-arm64 ]; then
      find "$outdir" -name toolchain.ninja -print0 | xargs -0 sed -i.bak 's/ -MMD / -MD /g'
    fi
  fi
  log "ninja libEGL libGLESv2"
  if [ "${IWN_DARWIN_SPLIT:-}" = build ]; then
    ninja -C "$outdir" -j "$jobs" libEGL libGLESv2
  else
    "$ninja_bin" -C "$outdir" -j "$jobs" libEGL libGLESv2
  fi
  case "$platform" in
    linux-x64) cp "$outdir/libEGL_angle.so" "$outdir/libGLESv2_angle.so" "$out/" ;;
    win32-x64) cp "$outdir/libEGL_angle.dll" "$outdir/libGLESv2_angle.dll" "$out/" ;;
    darwin-arm64) cp "$outdir/libEGL_angle.dylib" "$outdir/libGLESv2_angle.dylib" "$out/" ;;
  esac
  # The EGL/GLES headers the addon compiles against (Khronos, from ANGLE's include/).
  mkdir -p "$out/include"
  for d in EGL GLES2 GLES3 KHR; do cp -R "$root/angle/include/$d" "$out/include/"; done
  # ANGLE's platform methods (postWorkerTask), which the addon installs
  mkdir -p "$out/include/platform" && cp "$root/angle/include/platform/PlatformMethods.h" "$out/include/platform/"
  find "$out/include" -name .clang-format -delete # ANGLE's formatter settings, not headers
  # Every source file compiled into the two libraries (for THIRD_PARTY.json).
  [ -x "$ninja_bin" ] || ninja_bin=ninja
  # (tr: ninja.exe writes CRLF on Windows)
  "$ninja_bin" -C "$outdir" -t inputs libEGL libGLESv2 2> /dev/null | tr -d '\r' | grep -E '\.(c|cc|cpp|mm|m)$' | sort -u > "$work/angle-sources-$platform.txt" || true
  if [ ! -s "$work/angle-sources-$platform.txt" ]; then
    echo "build.sh: ninja listed no sources for libEGL/libGLESv2 (the inventory needs them)" >&2
    exit 1
  fi
}

# --- darwin-arm64 on a Mac that cannot run downloaded binaries (CommandLineTools only, Santa lockdown) -----------------
#
# IWN_DARWIN_SPLIT runs the build in three steps over two hosts, with the same pins and GN args:
#   sync   (the Mac)   gclient sync without CIPD/GCS deps or hooks; writes $IWN_ANGLE_WORK/darwin-gnfiles.tgz, the
#                      checkout's build files (gn's inputs)
#   gn     (a host where gn runs: Linux) unpacks that into $IWN_ANGLE_WORK/darwin-gn and runs gn gen with host_os=mac
#                      and the Mac's SDK facts (IWN_MAC_SDK_VERSION, IWN_MAC_SDK_BUILD, IWN_MAC_SDK_PATH,
#                      IWN_MAC_OS_BUILD, and IWN_MAC_WORK, the Mac's IWN_ANGLE_WORK; darwin/sdk_info.py, find_sdk.py)
#                      for Apple clang from CommandLineTools
#                      (IWN_MAC_CLANG_VERSION, default 21); writes $IWN_ANGLE_WORK/darwin-ninja.tgz (the out dir)
#   build  (the Mac)   unpacks darwin-ninja.tgz into the synced checkout, runs ninja (Homebrew's) and lays the bundle out
#                      as the one-host build does (strip -x keeps the ad-hoc signatures valid)
# The Metal internal shaders then compile at run time (CommandLineTools has no metal compiler).

gen_darwin_elsewhere() {
  local tgz="$work/darwin-gnfiles.tgz" g="$work/darwin-gn"
  [ -f "$tgz" ] || { echo "build.sh: $tgz missing (IWN_DARWIN_SPLIT=sync on the Mac writes it)" >&2; exit 64; }
  fetch "$work/depot_tools" "$DEPOT_TOOLS_GIT" "$DEPOT_TOOLS_COMMIT"
  export PATH="$work/depot_tools:$PATH" DEPOT_TOOLS_UPDATE=0 DEPOT_TOOLS_METRICS=0
  # gn writes paths to the SDK and toolchain relative to the out dir, so the checkout must sit at the Mac's depth:
  # IWN_MAC_WORK is the Mac's IWN_ANGLE_WORK.
  if [ -z "${IWN_MAC_WORK:-}" ]; then
    echo "build.sh: set IWN_MAC_WORK to the Mac's IWN_ANGLE_WORK (an absolute path)" >&2
    exit 64
  fi
  local mac_work=$IWN_MAC_WORK
  local depth here_depth pad=""
  depth=$(printf '%s' "$mac_work" | tr -s '/' '\n' | grep -c .)
  here_depth=$(printf '%s' "$g" | tr -s '/' '\n' | grep -c .)
  if [ "$here_depth" -gt "$depth" ]; then
    echo "build.sh: $g is deeper than the Mac's $mac_work; use a shorter IWN_ANGLE_WORK here" >&2
    exit 64
  fi
  while [ "$here_depth" -lt "$depth" ]; do pad="$pad/d"; here_depth=$((here_depth + 1)); done
  rm -rf "$g" && mkdir -p "$g$pad/angle-root" && tar -xzf "$tgz" -C "$g$pad/angle-root"
  local a="$g$pad/angle-root/angle"
  cp "$here/darwin/sdk_info.py" "$a/build/config/apple/sdk_info.py"
  cp "$here/darwin/find_sdk.py" "$a/build/mac/find_sdk.py"
  sed -i 's/^metal_internal_shader_compilation_supported =/metal_internal_shader_compilation_supported = false \&\&/' \
    "$a/src/libANGLE/renderer/metal/metal_backend.gni"
  local gn_rev
  # the gn ANGLE's DEPS pins (its buildtools/linux64 CIPD package)
  gn_rev=$(grep -A4 "'package': 'gn/gn/linux" "$a/DEPS" | grep -o 'git_revision:[0-9a-f]*' | head -1 | sed 's/git_revision://')
  printf 'gn/gn/${platform} git_revision:%s\n' "$gn_rev" > "$work/gn.ensure" # ${platform}: cipd's own host variable
  cipd ensure -root "$work/gn" -ensure-file "$work/gn.ensure"
  local dev=${IWN_MAC_DEVELOPER_DIR:-/Library/Developer/CommandLineTools}
  local clang_major=${IWN_MAC_CLANG_VERSION:-21}
  (cd "$a" && "$work/gn/gn" gen "out/$platform" --script-executable=python3 --args="$* use_system_xcode=true \
    clang_base_path=\"$dev/usr\" clang_use_chrome_plugins=false clang_version=\"$clang_major\" use_lld=false \
    host_os=\"mac\" host_cpu=\"arm64\"")
  # Chromium-clang-only flags Apple clang rejects, Chromium's always-on UBSan trap configs, and -MMD (see build_angle);
  # -Wno-unknown-warning-option quiets Apple clang about the -Wno-* flags of newer clangs it does not know.
  find "$a/out/$platform" -name '*.ninja' -print0 | xargs -0 sed -i -E \
    -e 's/ -f(diagnostics-show-inlining-chain|no-lifetime-dse|no-module-local-hints)\b//g' \
    -e 's/ -fsanitize(-trap|-ignore-for-ubsan-feature)?=[a-z-]+//g' -e 's/ -MMD / -MD /g' \
    -e 's/^( *cflags =)/\1 -Wno-unknown-warning-option/'
  tar -czf "$work/darwin-ninja.tgz" -C "$a/out" "$platform"
  log "wrote $work/darwin-ninja.tgz: copy it to the Mac's IWN_ANGLE_WORK and run IWN_DARWIN_SPLIT=build build.sh darwin-arm64"
  exit 0
}

unpack_darwin_ninja() {
  local outdir=$1 tgz="$work/darwin-ninja.tgz"
  [ -f "$tgz" ] || { echo "build.sh: $tgz missing (IWN_DARWIN_SPLIT=gn writes it)" >&2; exit 64; }
  rm -rf "$outdir" && mkdir -p "$(dirname "$outdir")" && tar -xzf "$tgz" -C "$(dirname "$outdir")"
  local sdk dev
  sdk=$(cd "$(xcrun --show-sdk-path)" && pwd -P)
  dev=$(xcode-select -p)
  mkdir -p "$outdir/sdk/xcode_links"
  ln -sfn "$sdk" "$outdir/sdk/xcode_links/$(basename "$sdk")"
  ln -sfn "$dev" "$outdir/sdk/xcode_links/$(basename "$dev")"
  touch "$outdir/build.ninja" "$outdir/build.ninja.stamp"
}

# The checkout's build files (gn's inputs), for IWN_DARWIN_SPLIT=gn on another host.
pack_darwin_gnfiles() {
  (cd "$work/angle-root" && find angle \( -name .git -o -name out \) -prune -o -type f \( -name '*.gn' -o -name '*.gni' \
    -o -name '*.py' -o -name '*.json' -o -name 'LASTCHANGE*' -o -name '*.txt' -o -name '*.pydeps' -o -name DEPS \
    -o \( -name '*.h' -path '*/gpu/config/*' \) \) -size -2M -print > "$work/darwin-gnfiles.lst" &&
    tar -czf "$work/darwin-gnfiles.tgz" -T "$work/darwin-gnfiles.lst")
  log "wrote $work/darwin-gnfiles.tgz: copy it to a host where gn runs and run IWN_DARWIN_SPLIT=gn build.sh darwin-arm64"
}

# --- lavapipe and the Vulkan loader (Linux) ---------------------------------------------------------------------------

# meson (pinned commit) run by depot_tools' Python 3.11, with Mesa's Python modules from CIPD wheels.
python_tools() {
  fetch "$work/depot_tools" "$DEPOT_TOOLS_GIT" "$DEPOT_TOOLS_COMMIT"
  export PATH="$work/depot_tools:$PATH" DEPOT_TOOLS_UPDATE=0 DEPOT_TOOLS_METRICS=0
  fetch "$work/meson" "$MESON_GIT" "$MESON_COMMIT"
  # depot_tools' own Python (CIPD); not ensure_bootstrap, which also fetches gsutil from storage.googleapis.com.
  [ -f "$work/depot_tools/python3_bin_reldir.txt" ] ||
    (set +u && cd "$work/depot_tools" && . ./cipd_bin_setup.sh && cipd_bin_setup > /dev/null && . ./bootstrap_python3 && bootstrap_python3)
  py="$work/depot_tools/$(cat "$work/depot_tools/python3_bin_reldir.txt")/python3"
  if [ ! -d "$work/wheels/.cipd" ]; then
    printf '%s\n' "$PY_WHEELS" > "$work/wheels.ensure"
    cipd ensure -root "$work/wheels" -ensure-file "$work/wheels.ensure"
  fi
  mkdir -p "$work/bin"
  printf '#!/bin/sh\nexec "%s" "%s/meson.py" "$@"\n' "$py" "$work/meson" > "$work/bin/meson"
  chmod +x "$work/bin/meson"
  export PATH="$work/bin:$PATH"
  # For meson and the generators ninja runs (Mesa only; gclient and gn use their own Python environment).
  mesa_pythonpath=$(find "$work/wheels" -name '*.whl' | tr '\n' ':')
}

build_llvm() {
  fetch "$work/llvm-project" "$LLVM_GIT" "$LLVM_COMMIT"
  [ -x "$work/prefix/llvm/bin/llvm-config" ] && return 0
  log "LLVM (static, X86 only)"
  local dir
  for dir in "$work"/llvm-project/*/; do
    case "$(basename "$dir")" in llvm | cmake | third-party | libc) ;; *) prune "$dir" ;; esac
  done
  prune "$work/llvm-project/llvm/test" "$work/llvm-project/llvm/unittests"
  # No zlib/zstd/libxml2/terminfo: nothing of LLVM's own optional dependencies ends up in lavapipe.
  cmake -S "$work/llvm-project/llvm" -B "$work/build/llvm" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$work/prefix/llvm" -DLLVM_TARGETS_TO_BUILD=X86 -DLLVM_ENABLE_PROJECTS= \
    -DLLVM_ENABLE_RTTI=ON -DLLVM_ENABLE_ZLIB=OFF -DLLVM_ENABLE_ZSTD=OFF -DLLVM_ENABLE_LIBXML2=OFF \
    -DLLVM_ENABLE_TERMINFO=OFF -DLLVM_ENABLE_LIBEDIT=OFF -DLLVM_INCLUDE_TESTS=OFF -DLLVM_INCLUDE_EXAMPLES=OFF \
    -DLLVM_INCLUDE_BENCHMARKS=OFF -DLLVM_INCLUDE_DOCS=OFF -DLLVM_BUILD_TOOLS=OFF -DLLVM_INCLUDE_UTILS=OFF \
    -DLLVM_OPTIMIZED_TABLEGEN=ON
  ninja -C "$work/build/llvm" -j "$jobs" llvm-config install-llvm-headers install-llvm-libraries install-cmake-exports
  mkdir -p "$work/prefix/llvm/bin"
  cp "$work/build/llvm/bin/llvm-config" "$work/prefix/llvm/bin/"
  # Installed: the objects and libraries can go. inventory.py still reads the ninja files and the generated sources.
  if [ "${CI:-}" = true ]; then find "$work/build/llvm" -type f \( -name '*.o' -o -name '*.a' \) -delete; fi
}

# Mesa's Vulkan drivers compile their internal shaders with glslangValidator: built from the glslang ANGLE's DEPS pin.
build_glslang_tool() {
  [ -x "$work/prefix/glslang/bin/glslangValidator" ] && return 0
  log "glslangValidator (ANGLE's third_party/glslang)"
  cmake -S "$work/angle-root/angle/third_party/glslang/src" -B "$work/build/glslang" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$work/prefix/glslang" -DENABLE_OPT=OFF -DGLSLANG_TESTS=OFF -DENABLE_HLSL=OFF
  ninja -C "$work/build/glslang" -j "$jobs" install
}

build_vulkan_loader() {
  fetch "$work/Vulkan-Headers" "$VULKAN_HEADERS_GIT" "$VULKAN_HEADERS_COMMIT"
  fetch "$work/Vulkan-Loader" "$VULKAN_LOADER_GIT" "$VULKAN_LOADER_COMMIT"
  log "Vulkan-Headers, Vulkan-Loader"
  cmake -S "$work/Vulkan-Headers" -B "$work/build/vulkan-headers" -G Ninja -DCMAKE_INSTALL_PREFIX="$work/prefix/vulkan"
  ninja -C "$work/build/vulkan-headers" install
  cmake -S "$work/Vulkan-Loader" -B "$work/build/vulkan-loader" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$work/prefix/vulkan" -DVULKAN_HEADERS_INSTALL_DIR="$work/prefix/vulkan" \
    -DBUILD_WSI_XCB_SUPPORT=OFF -DBUILD_WSI_XLIB_SUPPORT=OFF -DBUILD_WSI_WAYLAND_SUPPORT=OFF \
    -DBUILD_WSI_DIRECTFB_SUPPORT=OFF -DBUILD_TESTS=OFF -DUPDATE_DEPS=OFF -DSYSCONFDIR=/etc
  ninja -C "$work/build/vulkan-loader" -j "$jobs" install
  cp -L "$work/prefix/vulkan/lib64/libvulkan.so.1" "$out/" 2> /dev/null || cp -L "$work/prefix/vulkan/lib/libvulkan.so.1" "$out/"
}

# Mesa on Linux requires libdrm (its DRM format code): a static one from the libdrm ANGLE's DEPS pin (MIT), linked
# into lavapipe, so the bundle depends on no libdrm on the host.
build_libdrm() {
  [ -f "$work/prefix/libdrm/lib/pkgconfig/libdrm.pc" ] && return 0
  log "libdrm (static, ANGLE's third_party/libdrm)"
  meson setup "$work/build/libdrm" "$work/angle-root/angle/third_party/libdrm/src" --prefix="$work/prefix/libdrm" \
    --libdir=lib --buildtype=release -Ddefault_library=static -Db_staticpic=true -Dintel=disabled -Dradeon=disabled \
    -Damdgpu=disabled -Dnouveau=disabled -Dvmwgfx=disabled -Domap=disabled -Dexynos=disabled -Dfreedreno=disabled \
    -Dtegra=disabled -Detnaviv=disabled -Dcairo-tests=disabled -Dman-pages=disabled -Dvalgrind=disabled \
    -Dudev=false -Dtests=false -Dinstall-test-programs=false
  ninja -C "$work/build/libdrm" -j "$jobs" install
}

build_lavapipe() {
  fetch "$work/mesa" "$MESA_GIT" "$MESA_COMMIT"
  python_tools
  build_libdrm
  export PKG_CONFIG_PATH="$work/prefix/libdrm/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  log "Mesa lavapipe (meson)"
  cat > "$work/mesa-native.ini" << EOF
[binaries]
llvm-config = '$work/prefix/llvm/bin/llvm-config'
EOF
  # Only lavapipe: no window systems, GL, video or tools. Mesa's on-disk shader cache (default on) with zlib
  # compression; zstd off (nothing else needs it).
  export PYTHONPATH=$mesa_pythonpath
  [ -f "$work/build/mesa/build.ninja" ] || meson setup "$work/build/mesa" "$work/mesa" --native-file "$work/mesa-native.ini" \
    --buildtype=release -Db_ndebug=true -Dvulkan-drivers=swrast -Dgallium-drivers= -Dplatforms= \
    -Dglx=disabled -Degl=disabled -Dgbm=disabled -Dgles1=disabled -Dgles2=disabled -Dopengl=false \
    -Dllvm=enabled -Dshared-llvm=disabled -Dshader-cache=enabled -Dzlib=enabled -Dzstd=disabled \
    -Dxmlconfig=disabled -Dexpat=disabled -Dvalgrind=disabled -Dlibunwind=disabled -Dlmsensors=disabled \
    -Dbuild-tests=false -Dvulkan-layers= -Dtools= -Dvideo-codecs= -Dspirv-tools=disabled
  ninja -C "$work/build/mesa" -j "$jobs" src/gallium/targets/lavapipe/libvulkan_lvp.so
  cp "$work/build/mesa/src/gallium/targets/lavapipe/libvulkan_lvp.so" "$out/"
  printf '{"file_format_version": "1.0.0", "ICD": {"library_path": "./libvulkan_lvp.so", "api_version": "1.4.0"}}\n' > "$out/lvp_icd.json"
  # Every source file compiled into lavapipe (for THIRD_PARTY.json).
  "$work/angle-root/angle/third_party/ninja/ninja" -C "$work/build/mesa" -t inputs src/gallium/targets/lavapipe/libvulkan_lvp.so 2> /dev/null |
    grep -E '\.(c|cc|cpp)$' | sort -u > "$work/mesa-sources.txt" || true
  unset PYTHONPATH
}

# --- layout ---------------------------------------------------------------------------------------------------------

# The output directory is emptied first: only one this script made (its marker, or a finished bundle's BUNDLE.files),
# never a directory with other contents.
if [ "${IWN_DARWIN_SPLIT:-}" = sync ] || [ "${IWN_DARWIN_SPLIT:-}" = gn ] || [ "${IWN_GN_ARGS_ONLY:-}" = 1 ]; then
  : # these steps write into IWN_ANGLE_WORK only (or nothing)
elif [ -n "$(ls -A "$out")" ] && [ ! -e "$out/.iwn-angle-bundle" ] && [ ! -e "$out/BUNDLE.files" ]; then
  echo "build.sh: $out is not empty and is not a bundle directory; give an empty or new directory" >&2
  exit 64
fi
if [ "${IWN_DARWIN_SPLIT:-}" != sync ] && [ "${IWN_DARWIN_SPLIT:-}" != gn ] && [ "${IWN_GN_ARGS_ONLY:-}" != 1 ]; then
  find "$out" -mindepth 1 -delete
  touch "$out/.iwn-angle-bundle"
fi
case "$platform" in
  linux-x64)
    # The compilers named, so meson does not wrap them in a ccache it finds on PATH.
    export CC=${CC:-cc} CXX=${CXX:-c++}
    python_tools
    sync_angle
    build_glslang_tool
    export PATH="$work/prefix/glslang/bin:$PATH"
    build_llvm
    build_vulkan_loader
    build_lavapipe
    build_angle
    # Runtime libraries without debug info (build ids kept: Mesa keys its shader cache by lavapipe's).
    strip --strip-unneeded "$out"/*.so "$out/libvulkan.so.1"
    if readelf -d "$out"/*.so* | grep -E 'NEEDED.*(libatomic|libLLVM|libzstd|libexpat|libdrm|libX|libwayland)'; then
      echo "build.sh: a bundled library needs a library the bundle may not depend on (above)" >&2
      exit 1
    fi
    files=(libEGL_angle.so libGLESv2_angle.so libvulkan.so.1 libvulkan_lvp.so lvp_icd.json)
    ;;
  win32-x64)
    if [ "${IWN_GN_ARGS_ONLY:-}" != 1 ]; then
      sync_angle
      win_sdk_for_pin
      win_dynamic_crt
    fi
    build_angle
    files=(libEGL_angle.dll libGLESv2_angle.dll)
    ;;
  darwin-arm64)
    case "${IWN_DARWIN_SPLIT:-}" in
      sync)
        sync_angle
        pack_darwin_gnfiles
        exit 0
        ;;
      gn) build_angle ;; # exits after writing darwin-ninja.tgz
      build) ;;          # the checkout is the one the sync step made
      '') sync_angle ;;
      *) echo "build.sh: IWN_DARWIN_SPLIT is sync, gn or build" >&2; exit 64 ;;
    esac
    build_angle
    strip -x "$out"/*.dylib
    files=(libEGL_angle.dylib libGLESv2_angle.dylib)
    ;;
esac

sha256() { if command -v sha256sum > /dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
size() { wc -c < "$1" | tr -d ' '; }
: > "$out/BUNDLE.files"
for f in "${files[@]}"; do printf '%s %s %s\n' "$(size "$out/$f")" "$(sha256 "$out/$f")" "$f" >> "$out/BUNDLE.files"; done

{
  echo "ANGLE bundle $BUNDLE_VERSION for @iwer/angle-$platform, built from public upstream sources (packages/angle/build.sh)"
  echo "ANGLE: $ANGLE_GIT @ $ANGLE_COMMIT"
  if [ "$platform" = linux-x64 ]; then
    echo "Mesa (lavapipe): $MESA_GIT @ $MESA_COMMIT ($(cat "$work/mesa/VERSION"), on-disk shader cache)"
    echo "LLVM: $LLVM_GIT @ $LLVM_COMMIT ($("$work/prefix/llvm/bin/llvm-config" --version), static, X86)"
    echo "Vulkan-Loader: $VULKAN_LOADER_GIT @ $VULKAN_LOADER_COMMIT; Vulkan-Headers @ $VULKAN_HEADERS_COMMIT"
    echo "C/C++ compiler (lavapipe, LLVM, loader): $(${CC:-cc} --version | head -1)"
  fi
  if [ -n "${IWN_DARWIN_SPLIT:-}" ]; then
    echo "ANGLE toolchain: $(clang --version | head -1) ($(xcode-select -p)); ninja files from gn on another host (IWN_DARWIN_SPLIT); Metal internal shaders compiled at run time"
  else
    echo "ANGLE toolchain: ${IWN_CLANG_CIPD:-${IWN_CLANG_DIR:-Chromium prebuilt clang (ANGLE DEPS)}}${metal_note:-}"
  fi
  if [ -n "${win_sdk_note:-}" ]; then
    echo "Windows: ${IWN_MSVC_VERSION:-the installed Visual Studio}, $win_sdk_note; dynamic C runtime (/MD, not shipped)"
  fi
} > "$out/BUNDLE.txt"

log "licenses and THIRD_PARTY.json"
# UTF-8 for every file it reads and writes: Python on Windows would use the system's code page.
PYTHONUTF8=1 "$python" "$here/inventory.py" --platform "$platform" --work "$work" --out "$out"
rm -f "$out/.iwn-angle-bundle"
log "done: $out"
cat "$out/BUNDLE.files" >&2
