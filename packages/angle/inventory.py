#!/usr/bin/env python3
# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.
"""License inventory of one ANGLE bundle (build.sh calls it after the build).

Every source file compiled into a shipped library (ninja's inputs of the library targets) is attributed to a
component by its path, and every compiled file and header it includes (ninja's dependency log) is scanned for its
license notice. Writes into the bundle:

  THIRD_PARTY.json   per component: name, version, SPDX license, source URL, compiled-file count; plus every file
                     whose notice is not one of the component's licenses (for a human to check against the policy)
  licenses/          the license text of every component

Fails when a compiled file belongs to no known component (the inventory must stay complete), or when a compiled file
carries a notice from the deny list (GPL, LGPL, SGI Free Software License B): the bundle must not ship those.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
NINJA = "ninja"  # set in main(): ANGLE's own ninja (1.12, with `-t inputs`)

# Copyleft notices, looked for in the whole file, most specific first. A line break and a comment marker may stand between
# the words. A GPL text passes only with one of the exceptions named here; the word "exception" alone means nothing.
COPYLEFT_NOTICES = [
    ("SGI-B-2.0", re.compile(r"SGI\W+FREE\W+SOFTWARE\W+LICENSE\W+B", re.I)),
    ("GPL-3.0-or-later WITH Bison-exception-2.2", re.compile(r"special\W+exception.{0,400}\bBison\b", re.I | re.S)),
    ("GPL-3.0-or-later WITH GCC-exception-3.1", re.compile(r"GCC\W+Runtime\W+Library\W+Exception", re.I)),
    ("LGPL", re.compile(r"GNU\W+(Lesser|Library)\W+General\W+Public\W+License", re.I)),
    ("AGPL", re.compile(r"GNU\W+Affero\W+General\W+Public\W+License", re.I)),
    ("GPL", re.compile(r"GNU\W+General\W+Public\W+License", re.I)),
]
# The other notices, recognised in file headers.
NOTICES = [
    ("Apache-2.0", re.compile(r"Apache License,? Version 2\.0|SPDX-License-Identifier:\s*Apache-2\.0", re.I)),
    ("MIT", re.compile(r"Permission is hereby granted, free of charge|SPDX-License-Identifier:\s*MIT\b", re.I)),
    ("BSD-3-Clause", re.compile(r"Neither the name of|SPDX-License-Identifier:\s*BSD-3-Clause", re.I)),
    ("BSD-2-Clause", re.compile(r"Redistribution and use in source and binary forms|SPDX-License-Identifier:\s*BSD-2-Clause", re.I)),
    ("Zlib", re.compile(r"This software is provided 'as-is'|SPDX-License-Identifier:\s*Zlib", re.I)),
    ("ISC", re.compile(r"Permission to use, copy, modify, and(/or)? distribute this software for any|SPDX-License-Identifier:\s*ISC", re.I)),
    ("public-domain", re.compile(r"\bpublic domain\b|SPDX-License-Identifier:\s*(Unlicense|CC0)", re.I)),
]
COPYLEFT = re.compile(r"[AL]?GPL|SGI-B", re.I)
# GPL code that may be linked into any program, by SPDX name: Bison's parsers, GCC's runtime, the kernel's UAPI headers.
LINKING_EXCEPTIONS = re.compile(r"\bL?GPL-[\w.+-]+ WITH (Bison-exception-2\.2|GCC-exception-3\.1|Linux-syscall-note)(?![\w.-])")


def denied(notice):
    """A copyleft notice without one of LINKING_EXCEPTIONS (with one, it is reported for review instead)."""
    return bool(notice and COPYLEFT.search(LINKING_EXCEPTIONS.sub("", notice)))


SPDX = re.compile(r"SPDX-License-Identifier:\s*([A-Za-z0-9.+\- ()]+?)\s*(\*/|$)", re.M)


def notice_of(path):
    try:
        with open(path, "r", errors="replace") as f:
            text = f.read()
    except OSError:
        return None
    head = text[:6000]
    m = SPDX.search(head)
    spdx = m.group(1).strip() if m else None
    # Every copyleft notice counts, also below a permissive SPDX line: a file can carry somebody else's code.
    found = [name for name, rx in COPYLEFT_NOTICES if rx.search(text)]
    if spdx and COPYLEFT.search(spdx):
        found = [spdx] + [name for name in found if "WITH" not in name]
    if any("WITH" in name for name in found):
        found = [name for name in found if name != "GPL"]  # the text the exception belongs to
    if found:
        return " AND ".join(found)
    if spdx:
        return spdx
    for name, rx in NOTICES:
        if rx.search(head):
            return name
    return None


def readme_chromium(d):
    """Name, version and license of an ANGLE/Chromium third_party directory (README.chromium)."""
    info = {}
    p = os.path.join(d, "README.chromium")
    if os.path.exists(p):
        for line in open(p, errors="replace"):
            k, _, v = line.partition(":")
            if k.strip() in ("Name", "Version", "Revision", "License", "URL", "License File") and v.strip():
                info.setdefault(k.strip(), v.strip())
    return info


def first_license_file(d, names=("LICENSE", "LICENSE.txt", "LICENSE.TXT", "LICENSE.md", "COPYING", "license.rst")):
    for n in names:
        p = os.path.join(d, n)
        if os.path.isfile(p):
            return p
    return None


def ninja_deps(build_dir, target_files):
    """Headers included by the objects of build_dir (ninja -t deps), relative to it. The build dirs build only the
    shipped targets, so every recorded object is one of theirs; target_files is kept for the call sites."""
    try:
        out = subprocess.run([NINJA, "-C", build_dir, "-t", "deps"], capture_output=True, text=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError) as e:
        raise SystemExit(f"inventory: cannot read the headers of {build_dir}: {e}")
    headers, keep = set(), False
    objs = {os.path.basename(t) for t in target_files}
    for line in out.splitlines():
        if not line.startswith(" "):
            keep = any(line.split(":")[0].endswith((".o", ".obj")) for _ in [0])
            continue
        if keep:
            headers.add(line.strip())
    if not headers:
        raise SystemExit(f"inventory: ninja has no recorded headers for {build_dir}: they would not be scanned")
    return headers


# Compiled into every ANGLE bundle (check-bundle.mjs checks the same names).
REQUIRED_COMPONENTS = ("ANGLE", "Abseil", "LLVM libc++", "xxHash", "zlib", "Zstandard")

# Where the host's own headers live.
HOST_DIRS = ("/usr/", "/opt/", "/Library/", "/Applications/")

SYSTEM = {}  # notice -> count, for headers of the host's C library and compiler


def scan(build_dir, sources, work):
    """Notice per file for the compiled sources and every header they include. Headers of the host's C library, C++
    standard library and compiler (system paths) are only counted: their notices carry the runtime
    exceptions that make them usable by any program (glibc LGPL headers, libstdc++'s GCC Runtime Library Exception,
    the Linux UAPI syscall note), and no component of the bundle comes from them."""
    files = set(sources) | ninja_deps(build_dir, sources)
    result = {}
    inside = os.path.join(os.path.realpath(work), "")
    for rel in files:
        p = os.path.realpath(os.path.join(build_dir, rel))
        if not os.path.isfile(p):
            continue
        # The work directory itself may be under one of these; its files are the bundle's sources.
        if (not p.startswith(inside) and (p.startswith(HOST_DIRS) or "Program Files" in p)
                or "/lib/clang/" in p.replace(os.sep, "/") or "/sysroot/" in p.replace(os.sep, "/")):
            n = notice_of(p) or "(none found)"
            SYSTEM[n] = SYSTEM.get(n, 0) + 1
            continue
        result[p] = notice_of(p)
    return result


def same_family(notice, license_expr):
    if not notice or not license_expr:
        return True
    n = notice.replace("(", "").replace(")", "")
    if n in license_expr:
        return True
    return n.split(" ")[0] in license_expr.replace("(", " ").replace(")", " ").split()


def header_notice(path, needs_exception=False):
    """The leading comment of a source file (its license header), as text; with needs_exception, up to the comment
    that states the exception (a Bison parser's comes after its GPL text)."""
    try:
        text = open(path, errors="replace").read(20000)
    except OSError:
        return None
    m = re.match(r"\s*(/\*.*?\*/)", text, re.S)
    if m:
        # The first comment, and the ones after it until one states the terms (a Bison parser's or tzfile.h's
        # first comment is only a title).
        blocks = re.findall(r"/\*.*?\*/|(?:^[ \t]*//[^\n]*\n)+", text, re.S | re.M)[:6]
        out = []
        for b in blocks:
            out.append(b)
            if needs_exception:
                if re.search(r"exception", b, re.I):
                    break
            elif re.search(r"licen[cs]e|permission|redistribut|public domain", b, re.I):
                break
        return "\n\n".join(out)
    lines = []
    for line in text.splitlines():
        if line.strip().startswith(("//", "#!")) or (lines and not line.strip()):
            lines.append(line)
        elif lines or line.strip():
            break
    return "\n".join(lines).strip() or None


SECOND = [("Unicode-DFS-2015", re.compile(r"Unicode, Inc\.")), ("SoftFloat (BSD-3-Clause)", re.compile(r"SoftFloat", re.I))]


def second_notice(path):
    """A third-party notice inside a file whose header is the component's own: the comment blocks naming it."""
    try:
        text = open(path, errors="replace").read(40000)
    except OSError:
        return None
    for name, rx in SECOND:
        if not rx.search(text):
            continue
        blocks = [b for b in re.findall(r"/\*.*?\*/|(?:^[ \t]*//[^\n]*\n)+", text, re.S | re.M)
                  if rx.search(b) or "Copyright" in b]
        if blocks:
            return name, "\n\n".join(blocks[:4])
    return None


def embedded_notices(entries, notices, lic_dir, work):
    roots = sorted(((e["root"], e) for e in entries if e.get("root")), key=lambda r: -len(r[0]))
    out, written = [], {}
    os.makedirs(os.path.join(lic_dir, "notices"), exist_ok=True)
    for p, n in sorted(notices.items()):
        real = os.path.realpath(p)
        comp = next((e for r, e in roots if real.startswith(r + os.sep)), None)
        if comp is None:
            continue
        second = second_notice(real)
        if second:
            # a third-party notice after the component's own header (Unicode's in LLVM's ConvertUTF, ...)
            n, text = second
        elif not n or same_family(n, comp["license"]):
            continue
        else:
            text = header_notice(real, needs_exception="WITH" in n)
        if not text:
            continue
        key = hashlib.sha1(text.encode()).hexdigest()[:12]
        if key not in written:
            name = f"notices/{key}.txt"
            with open(os.path.join(lic_dir, name), "w") as f:
                f.write(f"{shown_path(real, work)}\n\n{text}\n")
            written[key] = f"licenses/{name}"
        out.append({"component": comp["name"], "file": shown_path(real, work), "notice": n,
                    "text": written[key]})
    return out


def shown_path(p, work):
    """A scanned file's path as THIRD_PARTY.json shows it: relative to its source tree ("angle/src/...",
    "mesa/src/..."), so the inventory does not depend on where the work directory or its checkouts live."""
    real = os.path.realpath(p)
    # ANGLE's vendored Vulkan-Loader/-Headers and the pinned checkouts show as the same project, so a build that
    # happened to read one tree or the other (a reused work dir) lists the same names and counts.
    for name, sub in (("Vulkan-Loader", ("angle-root", "angle", "third_party", "vulkan-loader", "src")),
                      ("Vulkan-Headers", ("angle-root", "angle", "third_party", "vulkan-headers", "src")),
                      ("angle", ("angle-root", "angle")), ("mesa", ("mesa",)), ("llvm-project", ("llvm-project",)),
                      ("Vulkan-Loader", ("Vulkan-Loader",)), ("Vulkan-Headers", ("Vulkan-Headers",))):
        root = os.path.realpath(os.path.join(work, *sub))
        if real.startswith(root + os.sep):
            return name + "/" + os.path.relpath(real, root).replace(os.sep, "/")
    return os.path.relpath(real, os.path.realpath(work)).replace(os.sep, "/")


def components_win32_runtime():
    """win32-x64 built by build.sh (Chromium's toolchain, dynamic CRT /MD): what the linker adds besides the checkout's
    sources. The Visual C++ runtime and the UCRT are DLLs the host provides (the Visual C++ Redistributable, Windows),
    not shipped; the only Microsoft code in the DLLs is the startup and glue code the /MD import libraries link into
    every program (ucrt.lib is import-only). They are not compiled from the checkout, so the source scan does not see
    them."""
    return [
        {"name": "Microsoft Visual C++ runtime: dynamic (/MD), not redistributed; only the import libraries' startup code is linked",
         "path": "msvc-dynamic-crt",
         "version": os.environ.get("IWN_MSVC_VERSION", "(the build's Visual Studio)"),
         "license": "LicenseRef-Microsoft-Visual-Studio-Distributable-Code",
         "source": "https://visualstudio.microsoft.com/license-terms/",
         "files": 0, "license_file": os.path.join(HERE, "licenses", "Microsoft-Visual-Cpp-Dynamic-Runtime.txt"), "root": None},
        {"name": "LLVM compiler-rt builtins (static, clang_rt.builtins)", "path": "compiler-rt-builtins",
         "version": os.environ.get("IWN_CLANG_VERSION_LABEL") or os.environ.get("IWN_CLANG_VERSION", "(the build's clang)"),
         "license": "Apache-2.0 WITH LLVM-exception", "source": "https://github.com/llvm/llvm-project/tree/main/compiler-rt",
         "files": 0, "license_file": os.path.join(HERE, "licenses", "Apache-2.0-WITH-LLVM-exception.txt"), "root": None},
    ]


def exact_versions(angle_root, entry):
    """Replaces README.chromium placeholders ("DEPS", "(see DEPS)", or a stale header version) with what the checkout
    pins: the DEPS revision of the project's src/ checkout, and for the Vulkan headers their own version macro."""
    path = entry.get("path", "").replace("\\", "/")  # an inventory written on Windows
    if path == "third_party/vulkan-headers":
        core = os.path.join(angle_root, path, "src", "include", "vulkan", "vulkan_core.h")
        try:
            text = open(core).read()
            patch = re.search(r"#define VK_HEADER_VERSION (\d+)", text).group(1)
            api = re.search(r"#define VK_HEADER_VERSION_COMPLETE VK_MAKE_API_VERSION\(0, (\d+), (\d+),", text)
            entry["version"] = f"{api.group(1)}.{api.group(2)}.{patch}"
        except (OSError, AttributeError):
            pass
        return
    if str(entry.get("version")) not in ("DEPS", "(see DEPS)"):
        return
    try:
        deps = open(os.path.join(angle_root, "DEPS")).read()
    except OSError:
        return
    for sub in (path + "/src", path):
        m = re.search(r"'%s': \{\s*'url': [^@]*@([0-9a-f]{40})" % re.escape(sub), deps)
        if m:
            entry["version"] = m.group(1)
            return


def components_angle(work, platform):
    root = os.path.join(work, "angle-root", "angle")
    out = os.path.join(root, "out", platform)
    srcs = [l.strip() for l in open(os.path.join(work, f"angle-sources-{platform}.txt")) if l.strip()]
    if not srcs:
        # (a CRLF list that matched nothing, a build that listed nothing): never an inventory without ANGLE
        raise SystemExit(f"inventory: angle-sources-{platform}.txt lists no compiled sources")
    comps, unknown = {}, []
    for s in srcs:
        p = os.path.normpath(os.path.join(out, s))
        rel = os.path.relpath(p, root)
        if rel.startswith("out" + os.sep):
            key = "ANGLE"  # generated sources
        elif rel.startswith("third_party" + os.sep):
            parts = rel.split(os.sep)
            key = os.path.join(parts[0], parts[1])
            if parts[1] == "vulkan-deps" and len(parts) > 2:
                key = os.path.join(parts[0], parts[1], parts[2])
        elif rel.startswith(os.path.join("src", "common", "third_party") + os.sep):
            key = os.path.join("src", "common", "third_party", rel.split(os.sep)[3])
        elif rel.startswith(("src" + os.sep, "util" + os.sep, "include" + os.sep)):
            key = "ANGLE"
        elif rel.startswith(("build" + os.sep, "buildtools" + os.sep)):
            key = "buildtools"
        else:
            unknown.append(rel)
            continue
        comps.setdefault(key, []).append(p)
    entries = []
    for key, files in sorted(comps.items()):
        d = root if key == "ANGLE" else os.path.join(root, key)
        info = readme_chromium(d) if key != "ANGLE" else {}
        if key in (os.path.join("third_party", "libc++"), os.path.join("third_party", "libc++abi")):
            info = {"Name": "LLVM " + key.split(os.sep)[1], "License": "Apache-2.0 WITH LLVM-exception",
                    "URL": "https://chromium.googlesource.com/external/github.com/llvm/llvm-project/" + key.split(os.sep)[1],
                    "License File": "src/LICENSE.TXT"}
        name = "ANGLE" if key == "ANGLE" else info.get("Name", key)
        lic_file = None
        if info.get("License File"):
            cand = os.path.join(d, info["License File"].split(",")[0].strip())
            lic_file = cand if os.path.isfile(cand) else None
        lic_file = lic_file or first_license_file(d) or first_license_file(os.path.join(d, "src"))
        entries.append({
            "name": name,
            "path": key,
            "version": ANGLE_COMMIT if key == "ANGLE"
            else (info.get("Version") if info.get("Version") not in (None, "N/A") else None) or info.get("Revision") or "(see DEPS)",
            "license": "BSD-3-Clause" if key == "ANGLE" else info.get("License", "?"),
            "source": ANGLE_GIT if key == "ANGLE" else info.get("URL", ANGLE_GIT + " (DEPS)"),
            "files": len(files),
            "license_file": lic_file,
            "root": os.path.realpath(d),
        })
    notices = scan(out, srcs, work)
    # Header-only components (included, not compiled on their own: llvm-libc via libc++, SPIR-V and Vulkan headers).
    known = {e["root"] for e in entries}
    tp = os.path.realpath(os.path.join(root, "third_party"))
    for p in sorted(notices):
        real = os.path.realpath(p)
        if not real.startswith(tp + os.sep) or any(real.startswith(k + os.sep) for k in known if k != os.path.realpath(root)):
            continue
        parts = os.path.relpath(real, tp).split(os.sep)
        sub = parts[0] if parts[0] != "vulkan-deps" else os.path.join(parts[0], parts[1])
        d = os.path.join(tp, sub)
        if d in known:
            continue
        known.add(d)
        info = readme_chromium(d)
        lic_file = None
        if info.get("License File"):
            cand = os.path.join(d, info["License File"].split(",")[0].strip())
            lic_file = cand if os.path.isfile(cand) else None
        if sub == "llvm-libc":
            # README.chromium still names LLVM's pre-2019 licenses; the files carry Apache-2.0 WITH LLVM-exception
            info["Name"] = "LLVM libc"
            info["License"] = "Apache-2.0 WITH LLVM-exception"
        if sub in ("libc++", "libc++abi"):
            # as for the compiled ones (no README.chromium license line)
            info.update({"Name": "LLVM " + sub, "License": "Apache-2.0 WITH LLVM-exception",
                         "URL": "https://chromium.googlesource.com/external/github.com/llvm/llvm-project/" + sub})
            cand = os.path.join(d, "src", "LICENSE.TXT")
            lic_file = cand if os.path.isfile(cand) else lic_file
        entries.append({
            "name": info.get("Name", sub) + " (headers)",
            "path": os.path.join("third_party", sub),
            "version": info.get("Version") if info.get("Version") not in (None, "N/A") else info.get("Revision", "(see DEPS)"),
            "license": info.get("License", "?"),
            "source": info.get("URL", ANGLE_GIT + " (DEPS)"),
            "files": 0,
            "license_file": lic_file or first_license_file(d) or first_license_file(os.path.join(d, "src")),
            "root": d,
        })
    for e in entries:
        exact_versions(root, e)
    return entries, unknown, notices


def ninja_inputs(build_dir, targets):
    try:
        out = subprocess.run([NINJA, "-C", build_dir, "-t", "inputs", *targets], capture_output=True, text=True,
                             check=True).stdout
    except (OSError, subprocess.CalledProcessError) as e:
        raise SystemExit(f"inventory: cannot list the sources of {build_dir}: {e}")
    sources = sorted({l.strip() for l in out.splitlines() if re.search(r"\.(c|cc|cpp)$", l.strip())})
    if not sources:
        raise SystemExit(f"inventory: ninja lists no compiled sources for {' '.join(targets)} in {build_dir}")
    return sources


def drm_notice_file(drm):
    """libdrm has no LICENSE file: its MIT notice, from xf86drm.c's header, written next to the work files."""
    text = header_notice(os.path.join(drm, "src", "xf86drm.c")) or ""
    out = os.path.join(os.path.dirname(drm), "libdrm-NOTICE.txt")
    with open(out, "w") as f:
        f.write("libdrm (xf86drm.c and the other files compiled in carry this notice)\n\n" + text + "\n")
    return out


def components_linux(work):
    entries = []
    mesa_build = os.path.join(work, "build", "mesa")
    srcs = [l.strip() for l in open(os.path.join(work, "mesa-sources.txt")) if l.strip()]
    if not srcs:
        raise SystemExit("inventory: mesa-sources.txt lists no compiled sources")
    mesa_ver = open(os.path.join(work, "mesa", "VERSION")).read().strip()
    entries.append({"name": "Mesa (lavapipe, gallium llvmpipe, NIR, util)", "path": "mesa", "version": f"{mesa_ver} ({MESA_COMMIT})",
                    "license": "MIT", "source": MESA_GIT, "files": len(srcs),
                    # Mesa's own MIT text, plus the other licenses its tree ships for files under them
                    "license_file": os.path.join(work, "mesa", "licenses", "MIT"),
                    "extra_license_files": [os.path.join(work, "mesa", "licenses", n) for n in ("BSL-1.0", "Apache-2.0")],
                    "root": os.path.realpath(os.path.join(work, "mesa"))})
    llvm_build = os.path.join(work, "build", "llvm")
    llvm_srcs = ninja_inputs(llvm_build, ["install-llvm-libraries"])
    loader_build = os.path.join(work, "build", "vulkan-loader")
    loader_srcs = ninja_inputs(loader_build, ["install"])
    drm_build = os.path.join(work, "build", "libdrm")
    drm_srcs = ninja_inputs(drm_build, ["install"])
    llvm_ver = subprocess.run([os.path.join(work, "prefix", "llvm", "bin", "llvm-config"), "--version"],
                              capture_output=True, text=True).stdout.strip()
    entries.append({"name": "LLVM", "path": "llvm-project", "version": f"{llvm_ver} ({LLVM_COMMIT})",
                    "license": "Apache-2.0 WITH LLVM-exception", "source": LLVM_GIT, "files": len(llvm_srcs),
                    "license_file": os.path.join(work, "llvm-project", "llvm", "LICENSE.TXT"),
                    # the regex library's BSD notice, which LLVM's LICENSE.TXT points to
                    "extra_license_files": [os.path.join(work, "llvm-project", "llvm", "lib", "Support", "COPYRIGHT.regex")],
                    "root": os.path.realpath(os.path.join(work, "llvm-project"))})
    drm = os.path.join(work, "angle-root", "angle", "third_party", "libdrm")
    drm_info = readme_chromium(drm)
    entries.append({"name": "libdrm (static, in lavapipe)", "path": "libdrm",
                    "version": drm_info.get("Revision") or drm_info.get("Version") or "(ANGLE DEPS)",
                    "license": "MIT", "source": drm_info.get("URL", "https://chromium.googlesource.com/chromiumos/third_party/libdrm"),
                    "files": len(drm_srcs), "license_file": first_license_file(os.path.join(drm, "src")) or drm_notice_file(drm),
                    "root": os.path.realpath(drm)})
    entries.append({"name": "Vulkan-Loader", "path": "Vulkan-Loader", "version": f"v1.4.363 ({VULKAN_LOADER_COMMIT})",
                    "license": "Apache-2.0", "source": VULKAN_LOADER_GIT, "files": len(loader_srcs),
                    "license_file": os.path.join(work, "Vulkan-Loader", "LICENSE.txt"),
                    "root": os.path.realpath(os.path.join(work, "Vulkan-Loader"))})
    notices = scan(mesa_build, srcs, work)
    notices.update(scan(llvm_build, llvm_srcs, work))
    notices.update(scan(loader_build, loader_srcs, work))
    notices.update(scan(drm_build, drm_srcs, work))
    return entries, notices


def main():
    global ANGLE_GIT, ANGLE_COMMIT, MESA_GIT, MESA_COMMIT, LLVM_GIT, LLVM_COMMIT, VULKAN_LOADER_GIT, VULKAN_LOADER_COMMIT
    ap = argparse.ArgumentParser()
    ap.add_argument("--platform", required=True)
    ap.add_argument("--work", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    pins = {}
    for line in open(os.path.join(HERE, "pins.env")):
        line = line.split("#", 1)[0].strip()
        if "=" in line:
            k, v = line.split("=", 1)
            # the upstream URLs (a mirror override is a build detail, not the component's source)
            pins[k] = v
    ANGLE_GIT, ANGLE_COMMIT = pins["ANGLE_GIT"], pins["ANGLE_COMMIT"]
    MESA_GIT, MESA_COMMIT = pins["MESA_GIT"], pins["MESA_COMMIT"]
    LLVM_GIT, LLVM_COMMIT = pins["LLVM_GIT"], pins["LLVM_COMMIT"]
    VULKAN_LOADER_GIT, VULKAN_LOADER_COMMIT = pins["VULKAN_LOADER_GIT"], pins["VULKAN_LOADER_COMMIT"]

    global NINJA
    ninja = os.path.join(a.work, "angle-root", "angle", "third_party", "ninja", "ninja")
    if os.name == "nt":
        ninja += ".exe"  # a checkout synced on Linux also has the Linux binary there
    NINJA = ninja if os.path.exists(ninja) else "ninja"
    entries, unknown, notices = components_angle(a.work, a.platform)
    if a.platform == "win32-x64":
        entries += components_win32_runtime()
    if a.platform == "linux-x64":
        more, mesa_notices = components_linux(a.work)
        entries += more
        notices.update(mesa_notices)
    if unknown:
        print("inventory: compiled files of no known component:\n  " + "\n  ".join(sorted(unknown)[:50]), file=sys.stderr)
        return 1
    missing = [n for n in REQUIRED_COMPONENTS if not any(e["name"].startswith(n) for e in entries)]
    if missing:
        print(f"inventory: components every ANGLE bundle compiles are missing: {', '.join(missing)}", file=sys.stderr)
        return 1
    # One entry per file, whichever path or tree the build reached it by (a symlinked checkout, ../ forms, a vendored
    # copy of a pinned project): keyed by the shown path, the first real path in sorted order kept.
    shown_root = a.work
    by_shown = {}
    for p, n in sorted((os.path.realpath(p), n) for p, n in notices.items()):
        by_shown.setdefault(shown_path(p, shown_root), (p, n))
    notices = dict(by_shown.values())
    denied_files = sorted((p, n) for p, n in notices.items() if denied(n))
    unusual = sorted((p, n) for p, n in notices.items()
                     if n and not denied(n)
                     and not re.match(r"^\(?(MIT|BSD-[23]-Clause|Apache-2\.0|Zlib|ISC|BSL-1\.0)", n))
    lic_dir = os.path.join(a.out, "licenses")
    shutil.rmtree(lic_dir, ignore_errors=True)
    os.makedirs(lic_dir)
    for e in entries:
        src = e.pop("license_file")
        base = re.sub(r"[^A-Za-z0-9.+-]+", "_", e["path"].replace(os.sep, "_"))
        if src:
            dst = base + ".txt"
            shutil.copyfile(src, os.path.join(lic_dir, dst))
            e["license_text"] = f"licenses/{dst}"
        else:
            e["license_text"] = None
        extra = []
        for x in e.pop("extra_license_files", []):
            if os.path.isfile(x):
                dst = f"{base}.{os.path.basename(x)}.txt"
                shutil.copyfile(x, os.path.join(lic_dir, dst))
                extra.append(f"licenses/{dst}")
        if extra:
            e["additional_license_texts"] = extra
    # Notices of code embedded in a component under another license (a BSD regex library in LLVM, a public-domain or
    # Unicode-licensed file, Berkeley SoftFloat in Mesa, ...): each such file's own header, shipped as written.
    embedded = embedded_notices(entries, notices, lic_dir, shown_root)
    for e in entries:
        e.pop("root", None)
    doc = {
        "package": f"@iwer/angle-{a.platform}",
        "bundle_version": pins["BUNDLE_VERSION"],
        "components": entries,
        "notices_scanned": len(notices),
        "notices_by_license": {},
        "files_with_other_notices": sorted(({"file": shown_path(p, shown_root), "notice": n} for p, n in unusual),
                                          key=lambda e: e["file"]),
        "files_with_denied_notices": sorted(({"file": shown_path(p, shown_root), "notice": n} for p, n in denied_files),
                                           key=lambda e: e["file"]),
        "embedded_notices": embedded,
        "system_headers_by_notice": SYSTEM,
    }
    for n in notices.values():
        doc["notices_by_license"][n or "(none found)"] = doc["notices_by_license"].get(n or "(none found)", 0) + 1
    # Map keys in sorted order: the deps log's order is the build's, not the inventory's.
    doc["notices_by_license"] = dict(sorted(doc["notices_by_license"].items()))
    doc["system_headers_by_notice"] = dict(sorted(SYSTEM.items()))
    with open(os.path.join(a.out, "THIRD_PARTY.json"), "w") as f:
        json.dump(doc, f, indent=2, sort_keys=False)
        f.write("\n")
    missing = [e["name"] for e in entries if not e["license_text"]]
    if missing:
        print("inventory: no license text found for: " + ", ".join(missing), file=sys.stderr)
        return 1
    if denied_files:
        print("inventory: compiled files under a denied license:\n  " +
              "\n  ".join(f"{n}: {p}" for p, n in denied_files[:50]), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
