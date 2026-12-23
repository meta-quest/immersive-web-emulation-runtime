#!/usr/bin/env python3
"""Lays out a copy of MSVC and the Windows SDK as depot_tools' packaged Windows toolchain, for an interim ANGLE build
on a Windows host without Visual Studio (win/build-interim.ps1). Runs anywhere (Linux included); the result is copied
to the Windows host at --host-root.

    package-toolchain.py --msvc <...>/VC/Tools/MSVC/<version> --sdk <dir with Include/<v>, Lib/<v>, bin/>
        [--redist <...>/VC/Redist/MSVC/<version>] [--debuggers <SDK Debuggers dir>] --host-root 'F:\\iwsdk\\wtc' OUT

The layout: VC/Tools/MSVC/<version>/{bin/Hostx64/x64, include, lib/x64, crt, atlmfc}, win_sdk/{Include,Lib,bin}/<sdk>
plus win_sdk/bin/SetEnv.<cpu>.json and SetEnv.cmd (what Chromium's setup_toolchain.py reads; the paths in SetEnv.cmd are
absolute, so --host-root must be where it will live), sys64/ (the VC++ runtime DLLs vs_toolchain.py copies into the out
directory; they are not shipped), win_sdk/Debuggers/x64 and win_sdk/Redist/D3D/x64 (likewise copied by the build).

SDKs older than the one the ANGLE pin expects lack its newest NTDDI_* constant; --alias-ntddi NEW=OLD defines it in
the copy's sdkddkver.h (the interim build of 63ca6dbc used NTDDI_WIN11_BR=NTDDI_WIN11_GE with SDK 10.0.26100.0).
"""
import argparse
import json
import os
import shutil

ap = argparse.ArgumentParser()
ap.add_argument("--msvc", required=True, help=".../VC/Tools/MSVC/<version>")
ap.add_argument("--sdk", required=True, help="the SDK root: Include/<version>, Lib/<version>, bin/[<version>/]x64")
ap.add_argument("--redist", help=".../VC/Redist/MSVC/<version> (default: next to --msvc)")
ap.add_argument("--debuggers", help="the SDK's Debuggers directory (dbghelp.dll ...)")
ap.add_argument("--alias-ntddi", action="append", default=[], help="NEW=OLD: #define NTDDI_NEW NTDDI_OLD")
ap.add_argument("--host-root", required=True, help="the Windows path the toolchain will live at, e.g. F:\\iwsdk\\wtc")
ap.add_argument("out")
a = ap.parse_args()

msvc_ver = os.path.basename(os.path.normpath(a.msvc))
sdk_ver = sorted(os.listdir(os.path.join(a.sdk, "Include")))[-1]
out = a.out
M = ["VC", "Tools", "MSVC", msvc_ver]
mdir = os.path.join(out, *M)
skip_pdb = shutil.ignore_patterns("*.pdb")


def copy(src, dst, ignore=None):
    if os.path.exists(src):
        shutil.copytree(src, dst, ignore=ignore, dirs_exist_ok=True)


copy(os.path.join(a.msvc, "bin", "Hostx64", "x64"), os.path.join(mdir, "bin", "Hostx64", "x64"))
for d in ("include", "crt"):
    copy(os.path.join(a.msvc, d), os.path.join(mdir, d))
# lib/x64 with its PDBs: Chromium links with /WX, and a missing libcmt.amd64.pdb is warning LNK4099.
copy(os.path.join(a.msvc, "lib", "x64"), os.path.join(mdir, "lib", "x64"))
copy(os.path.join(a.msvc, "atlmfc", "include"), os.path.join(mdir, "atlmfc", "include"))
copy(os.path.join(a.msvc, "atlmfc", "lib", "x64"), os.path.join(mdir, "atlmfc", "lib", "x64"), skip_pdb)

S = os.path.join(out, "win_sdk")
for d in ("ucrt", "um", "shared", "winrt", "cppwinrt"):
    copy(os.path.join(a.sdk, "Include", sdk_ver, d), os.path.join(S, "Include", sdk_ver, d))
for d in ("ucrt", "um"):
    copy(os.path.join(a.sdk, "Lib", sdk_ver, d, "x64"), os.path.join(S, "Lib", sdk_ver, d, "x64"), skip_pdb)
sdk_bin = os.path.join(a.sdk, "bin", sdk_ver, "x64")
if not os.path.isdir(sdk_bin):
    sdk_bin = os.path.join(a.sdk, "bin", "x64")
copy(sdk_bin, os.path.join(S, "bin", sdk_ver, "x64"))
d3d = os.path.join(S, "Redist", "D3D", "x64")
os.makedirs(d3d, exist_ok=True)
shutil.copy(os.path.join(sdk_bin, "d3dcompiler_47.dll"), d3d)
if a.debuggers:
    dbg = os.path.join(S, "Debuggers", "x64")
    os.makedirs(dbg, exist_ok=True)
    for f in ("dbghelp.dll", "dbgcore.dll", "symsrv.dll"):
        if os.path.exists(os.path.join(a.debuggers, "x64", f)):
            shutil.copy(os.path.join(a.debuggers, "x64", f), dbg)
redist = a.redist or os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.normpath(a.msvc)))),
                                  "Redist", "MSVC", msvc_ver)
crt = next((os.path.join(redist, "x64", d) for d in sorted(os.listdir(os.path.join(redist, "x64")))
            if d.startswith("Microsoft.VC") and d.endswith(".CRT")), None)
os.makedirs(os.path.join(out, "sys64"), exist_ok=True)
for f in os.listdir(crt):
    if f.endswith(".dll"):
        shutil.copy(os.path.join(crt, f), os.path.join(out, "sys64"))

for alias in a.alias_ntddi:
    new, old = alias.split("=")
    p = os.path.join(S, "Include", sdk_ver, "shared", "sdkddkver.h")
    text = open(p, newline="").read()
    if f"NTDDI_{new} " not in text:
        anchor = f"#define NTDDI_{old} "
        text = text.replace(anchor, f"/* interim alias (package-toolchain.py) */\r\n#define NTDDI_{new} NTDDI_{old}\r\n" + anchor, 1)
        open(p, "w", newline="").write(text)

env = {
    "PATH": [M + ["bin", "Hostx64", "x64"], ["win_sdk", "bin", sdk_ver, "x64"]],
    "INCLUDE": [M + ["include"], M + ["atlmfc", "include"]]
    + [["win_sdk", "Include", sdk_ver, d] for d in ("ucrt", "um", "shared", "winrt", "cppwinrt")],
    "LIB": [M + ["lib", "x64"], M + ["atlmfc", "lib", "x64"], ["win_sdk", "Lib", sdk_ver, "ucrt", "x64"],
            ["win_sdk", "Lib", sdk_ver, "um", "x64"]],
    "LIBPATH": [M + ["lib", "x64"], M + ["atlmfc", "lib", "x64"]],
    "VSINSTALLDIR": [[".\\"]],
    "VCINSTALLDIR": [["VC\\"]],
}
# Only x64 is built; setup_toolchain.py still reads every cpu's file when gn defines the toolchains.
for cpu in ("x64", "x86", "arm64", "arm"):
    with open(os.path.join(S, "bin", f"SetEnv.{cpu}.json"), "w") as f:
        json.dump({"env": env}, f, indent=1)
# On Windows, setup_toolchain.py checks the JSON against SetEnv.cmd: the same values, absolute.
j = lambda e: "\\".join([a.host_root] + e)
lines = ["@echo off", 'set "PATH=%s;%%PATH%%"' % ";".join(j(e) for e in env["PATH"])]
lines += ['set "%s=%s"' % (k, ";".join(j(e) for e in env[k])) for k in ("INCLUDE", "LIB", "LIBPATH")]
lines += ['set "VSINSTALLDIR=%s\\.\\"' % a.host_root, 'set "VCINSTALLDIR=%s\\VC\\"' % a.host_root]
with open(os.path.join(S, "bin", "SetEnv.cmd"), "w", newline="") as f:
    f.write("\r\n".join(lines) + "\r\n")
with open(os.path.join(out, "toolchain.json"), "w") as f:
    json.dump({"msvc": msvc_ver, "sdk": sdk_ver, "host_root": a.host_root}, f)
print(f"MSVC {msvc_ver}, SDK {sdk_ver} -> {out} (for {a.host_root})")
