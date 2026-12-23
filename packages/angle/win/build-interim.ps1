# Builds the win32-x64 ANGLE bundle on a Windows host that has no Visual Studio, Git Bash or network access to Chromium's
# storage: the documented equivalent of `packages/angle/build.sh win32-x64` for an INTERIM verification build. The
# release build is the "ANGLE bundles" workflow on a GitHub Windows runner (build.sh win32-x64); rebuild there before
# publishing. See packages/angle/README.md, "Windows without Visual Studio".
#
#   powershell -File build-interim.ps1 -Checkout F:\b\angle -Toolchain F:\b\wtc -Clang F:\b\clang -ArgsFile args.gn `
#       -Package F:\b\pkg\angle -Out F:\b\bundle
#
#   -Checkout   the pinned ANGLE checkout (gclient on Linux with target_os=["win"]), with the Windows binaries the hooks
#               would fetch: buildtools\win\gn.exe, third_party\ninja\ninja.exe, third_party\cpython3\host (CIPD)
#   -Toolchain  MSVC + Windows SDK laid out by win/package-toolchain.py (its -host-root is this path)
#   -Clang      a Windows clang (bin\clang-cl.exe, lld-link.exe, llvm-rc.exe; lib\clang\<v>), e.g. CIPD's
#               fuchsia/third_party/clang/windows-amd64 at pins.env's revision
#   -ArgsFile   IWN_GN_ARGS_ONLY=1 IWN_CLANG_DIR=<Clang, as F:/...> IWN_CLANG_VERSION=<v> build.sh win32-x64 > args.gn
#   -Package    packages/angle (inventory.py, licenses/, pins.env)
#   -Out        the bundle directory (DLLs, include/, BUNDLE.files, THIRD_PARTY.json, licenses/; BUNDLE.txt is written by
#               the caller, who knows where the toolchain came from)
param(
  [Parameter(Mandatory)] [string]$Checkout,
  [Parameter(Mandatory)] [string]$Toolchain,
  [Parameter(Mandatory)] [string]$Clang,
  [Parameter(Mandatory)] [string]$ArgsFile,
  [Parameter(Mandatory)] [string]$Package,
  [Parameter(Mandatory)] [string]$Out,
  [int]$Jobs = 16
)
$ErrorActionPreference = 'Stop'
$tc = (Get-Content (Join-Path $Toolchain 'toolchain.json') -Raw | ConvertFrom-Json)

# depot_tools' packaged-toolchain mode: build\win_toolchain.json names it (the "version" label must be the one the pin's
# vs_toolchain.py lists first), and clang-cl's /winsysroot expects the SDK at "Windows Kits\10".
$vsVersion = (Select-String -Path (Join-Path $Checkout 'build\vs_toolchain.py') -Pattern "^\s+\('(\d{4})', '[\d.]+'\),").Matches[0].Groups[1].Value
@{ path = $Toolchain; version = $vsVersion; win_sdk = (Join-Path $Toolchain 'win_sdk'); wdk = '';
   runtime_dirs = @((Join-Path $Toolchain 'sys64'), (Join-Path $Toolchain 'sys64')) } |
  ConvertTo-Json | Out-File -Encoding ascii (Join-Path $Checkout 'build\win_toolchain.json')
New-Item -ItemType Directory -Force (Join-Path $Toolchain 'Windows Kits') | Out-Null
if (-not (Test-Path (Join-Path $Toolchain 'Windows Kits\10'))) {
  cmd /c mklink /J (Join-Path $Toolchain 'Windows Kits\10') (Join-Path $Toolchain 'win_sdk') | Out-Null
}
# rc.py runs clang-cl from third_party\llvm-build\Release+Asserts (where the clang hook would put it) and the hermetic
# rc.exe from build\toolchain\win\rc\win: the clang given, and rc_shim.c over its llvm-rc.
New-Item -ItemType Directory -Force (Join-Path $Checkout 'third_party\llvm-build') | Out-Null
if (-not (Test-Path (Join-Path $Checkout 'third_party\llvm-build\Release+Asserts'))) {
  cmd /c mklink /J (Join-Path $Checkout 'third_party\llvm-build\Release+Asserts') $Clang | Out-Null
}
# Chromium links clang's runtime from lib\clang\<v>\lib\windows\clang_rt.*-x86_64.lib; LLVM's per-target layout
# (lib\x86_64-pc-windows-msvc, no arch suffix) is mirrored there.
$clangVer = (Get-ChildItem (Join-Path $Clang 'lib\clang') | Select-Object -First 1).Name
$rtWin = Join-Path $Clang "lib\clang\$clangVer\lib\windows"
$rtTarget = Join-Path $Clang "lib\clang\$clangVer\lib\x86_64-pc-windows-msvc"
if ((Test-Path $rtTarget) -and -not (Test-Path (Join-Path $rtWin 'clang_rt.builtins-x86_64.lib'))) {
  New-Item -ItemType Directory -Force $rtWin | Out-Null
  Get-ChildItem $rtTarget -Filter '*.lib' | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $rtWin ($_.BaseName + '-x86_64.lib'))
  }
}
$rcDir = Join-Path $Checkout 'build\toolchain\win\rc\win'
# (rc_shim is a build tool that never ships; /MT keeps it runnable on a build host without the Redistributable.)
Copy-Item (Join-Path $Clang 'bin\llvm-rc.exe') $rcDir -Force
cmd /c "call `"$Toolchain\win_sdk\bin\SetEnv.cmd`" /x64 && `"$Clang\bin\clang-cl.exe`" /nologo /O2 /MT `"$PSScriptRoot\rc_shim.c`" /Fe:`"$rcDir\rc.exe`" /Fo:`"$env:TEMP\rc_shim.obj`""
if ($LASTEXITCODE -ne 0) { throw 'rc_shim build failed' }

# The dynamic C/C++ runtime (/MD), as build.sh's win_dynamic_crt selects it: Chromium's default_crt picks the static one
# for every non-component build and has no gn arg, so its non-component branch is pointed at Chromium's own
# dynamic_crt config. Nothing else changes; the DLLs then import vcruntime140.dll and the UCRT, which the host's
# Visual C++ Redistributable and Windows provide, and no Microsoft runtime code ships in them.
$crtGn = Join-Path $Checkout 'build\config\win\BUILD.gn'
$crtText = [IO.File]::ReadAllText($crtGn)
$static = [regex]::Matches($crtText, 'configs = \[ ":static_crt" \]').Count
if ($static -eq 1) {
  [IO.File]::WriteAllText($crtGn, $crtText.Replace('configs = [ ":static_crt" ]', 'configs = [ ":dynamic_crt" ]'))
} elseif ($static -ne 0 -or [regex]::Matches($crtText, 'configs = \[ ":dynamic_crt" \]').Count -ne 3) {
  throw "$crtGn`: expected default_crt to select :static_crt once (or the edit already made), found $static"
}

$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '1'
# The commit ANGLE reports in GL_VERSION, also from a checkout without git (ANGLE's src/commit_id.py reads it).
$env:ANGLE_UPSTREAM_HASH = ((Select-String -Path (Join-Path $Package 'pins.env') -Pattern '^ANGLE_COMMIT=(.+)$').Matches[0].Groups[1].Value).Trim()
$env:PATH = "$Checkout\third_party\cpython3\host\bin;$Checkout\third_party\ninja;$Checkout\buildtools\win;" + $env:PATH
$outdir = Join-Path $Checkout 'out\win32-x64'
New-Item -ItemType Directory -Force $outdir | Out-Null
Copy-Item $ArgsFile (Join-Path $outdir 'args.gn') -Force
Push-Location $Checkout
& gn.exe gen out\win32-x64
if ($LASTEXITCODE -ne 0) { throw 'gn gen failed' }
$mt = Get-ChildItem -Recurse $outdir -Filter '*.ninja' | Select-String -Pattern '(^| )/MTd?( |$)' -List
if ($mt) { throw "ninja files still compile with the static CRT (/MT): $(($mt | Select-Object -First 5).Path -join ', ')" }
& ninja.exe -C out\win32-x64 -j $Jobs libEGL libGLESv2
if ($LASTEXITCODE -ne 0) { throw 'ninja failed' }

# The layout build.sh writes.
New-Item -ItemType Directory -Force $Out, (Join-Path $Out 'include\platform') | Out-Null
foreach ($f in 'libEGL_angle.dll', 'libGLESv2_angle.dll') { Copy-Item (Join-Path $outdir $f) $Out -Force }
foreach ($d in 'EGL', 'GLES2', 'GLES3', 'KHR') { Copy-Item -Recurse -Force (Join-Path $Checkout "include\$d") (Join-Path $Out 'include') }
Copy-Item (Join-Path $Checkout 'include\platform\PlatformMethods.h') (Join-Path $Out 'include\platform') -Force
Get-ChildItem -Recurse -Force (Join-Path $Out 'include') -Filter '.clang-format' | Remove-Item -Force
$lines = foreach ($f in 'libEGL_angle.dll', 'libGLESv2_angle.dll') {
  $p = Join-Path $Out $f
  '{0} {1} {2}' -f (Get-Item $p).Length, (Get-FileHash -Algorithm SHA256 $p).Hash.ToLower(), $f
}
[IO.File]::WriteAllText((Join-Path $Out 'BUNDLE.files'), ($lines -join "`n") + "`n")

# THIRD_PARTY.json and licenses/: inventory.py over the build's ninja inputs and deps log, as build.sh does. It expects
# the checkout at <work>\angle-root\angle.
$work = Join-Path $env:TEMP 'iwn-angle-inventory'
New-Item -ItemType Directory -Force (Join-Path $work 'angle-root') | Out-Null
if (-not (Test-Path (Join-Path $work 'angle-root\angle'))) { cmd /c mklink /J (Join-Path $work 'angle-root\angle') $Checkout | Out-Null }
& ninja.exe -C out\win32-x64 -t inputs libEGL libGLESv2 | Where-Object { $_ -match '\.(c|cc|cpp)$' } | Sort-Object -Unique |
  Out-File -Encoding ascii (Join-Path $work 'angle-sources-win32-x64.txt')
Pop-Location
$env:IWN_MSVC_VERSION = "MSVC $($tc.msvc)"
$env:IWN_WINSDK_VERSION = "Windows SDK $($tc.sdk)"
$clangVersion = (Get-ChildItem (Join-Path $Clang 'lib\clang') | Select-Object -First 1).Name
$env:IWN_CLANG_VERSION = "clang $clangVersion ($Clang)"
& python3.exe (Join-Path $Package 'inventory.py') --platform win32-x64 --work $work --out $Out
if ($LASTEXITCODE -ne 0) { throw 'inventory failed' }
"build-interim: $Out"
