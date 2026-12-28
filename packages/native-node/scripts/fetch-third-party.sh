#!/usr/bin/env bash
# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.
#
# Downloads the third-party sources the addon compiles, at the versions ../native/THIRD_PARTY.md pins, into one
# directory per project (the IWN_THIRD_PARTY_DIR layout). With --headset, also those only the headset runtime needs.
#
#   scripts/fetch-third-party.sh <IWN_THIRD_PARTY_DIR> [--headset]
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 || ${2:---headset} != --headset ]]; then
  echo "usage: $0 <third-party dir to create> [--headset]" >&2
  exit 2
fi
out=$1
mkdir -p "$out"
cd "$out"

# Prints the SHA-256 of <file>.
sha256() {
  local actual
  if command -v sha256sum > /dev/null; then actual=$(sha256sum "$1"); else actual=$(shasum -a 256 "$1"); fi
  actual=${actual#\\} # GNU sha256sum marks an escaped file name (Windows paths) with a leading backslash
  echo "${actual%% *}"
}

# Fails unless <file> has the SHA-256 <expected>.
check() {
  local file=$1 expected=$2 actual
  actual=$(sha256 "$file")
  if [[ "$actual" != "$expected" ]]; then
    echo "$0: $file has the wrong SHA-256: expected $expected, got $actual" >&2
    exit 1
  fi
}

# <directory> <url> [sha256]   (version as THIRD_PARTY.md pins it). A URL that names a release by version comes with its
# SHA-256, checked before anything is unpacked; the others name a git commit.
fetch() {
  local dir=$1 url=$2 sha256=${3:-}
  if [[ -d "$dir" ]]; then return; fi
  rm -rf "$dir.tmp"
  mkdir -p "$dir.tmp"
  curl -fsSL --retry 5 --retry-all-errors -o "$dir.tar.gz" "$url"
  if [[ -n "$sha256" ]]; then check "$dir.tar.gz" "$sha256"; fi
  tar -xz -C "$dir.tmp" --strip-components=1 < "$dir.tar.gz"
  rm "$dir.tar.gz"
  mv "$dir.tmp" "$dir"
}
gh() { echo "https://codeload.github.com/$1/tar.gz/$2"; }

fetch freetype "$(gh freetype/freetype f4205da14867c5387cd6a329b90ee10a6df6eeff)"   # 2.14.2
fetch harfbuzz "$(gh harfbuzz/harfbuzz da69b6585cad71ff72d06d7563952cbf52b7735a)"   # 14.0.0
fetch brotli "$(gh google/brotli 028fb5a23661f123017c060daa546b55cf4bde29)"         # 1.2.0
fetch stb "$(gh nothings/stb 2e2bef463a5b53ddf8bb788e25da6b8506314c08)"             # stb_image_write 1.16
fetch libwebp "https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-1.4.0.tar.gz" \
  61f873ec69e3be1b99535634340d5bde750b2e4447caa1db9f61be3fd49ab1e5
fetch libogg "https://downloads.xiph.org/releases/ogg/libogg-1.3.5.tar.gz" \
  0eb4b4b9420a0f51db142ba3f9c64b333f826532dc0f48c6410ae51f4799b664
fetch libvorbis "https://gitlab.xiph.org/xiph/vorbis/-/archive/2d79800b6751dddd4b8b4ad50832faa5ae2a00d9/vorbis.tar.gz"
fetch dr_libs "$(gh mackron/dr_libs fa931f3285ced10ace628f7f1ac951e1951e7ea6)"      # dr_mp3 0.7.3
fetch zlib "https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz" \
  9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23 # Windows only (crc32)
if [[ ! -d sqlite ]]; then # 3.53.2; the two files the build compiles are checked
  rm -rf sqlite-amalgamation-3530200
  curl -fsSL --retry 5 --retry-all-errors -o sqlite.zip "https://www.sqlite.org/2026/sqlite-amalgamation-3530200.zip"
  # Git Bash on GitHub's Windows machines has no unzip; the tar that comes with Windows reads zip files.
  if command -v unzip > /dev/null; then unzip -q sqlite.zip; else "${SYSTEMROOT:-}/System32/tar.exe" -xf sqlite.zip; fi
  check sqlite-amalgamation-3530200/sqlite3.c 0a409f1633283fa31a9126b11fbfd64a1991c5d30defad07e5745d4667f5e23d
  check sqlite-amalgamation-3530200/sqlite3.h 9e69a1353a4288450b0d5239ede11fc7f1f4c8e5eb07491fc8317eacb5b7de7e
  mv sqlite-amalgamation-3530200 sqlite
  rm sqlite.zip
fi
# stb_image.h 2.34 is newer than the rest of the stb tree above. Replaced also in a folder from an earlier run.
stb_image_commit=1da9ade1e66195252114f5da497f244704a6c58d
stb_image_sha256=dfc2aadda6295f67f677587773f25e5bf8c8ad427ed0db7c518525c91e72e020
if [[ ! -f stb/stb_image.h || "$(sha256 stb/stb_image.h)" != "$stb_image_sha256" ]]; then
  curl -fsSL --retry 5 --retry-all-errors -o stb/stb_image.h.tmp "https://raw.githubusercontent.com/nothings/stb/$stb_image_commit/stb_image.h"
  check stb/stb_image.h.tmp "$stb_image_sha256"
  mv stb/stb_image.h.tmp stb/stb_image.h
fi
if [[ ${2:-} == --headset ]]; then
  fetch openxr "$(gh KhronosGroup/OpenXR-SDK f2448a8797c85814aa892efc1ab8707900fbcc78)"     # 1.1.63
  fetch jsoncpp "$(gh open-source-parsers/jsoncpp 89e2973c754a9c02a49974d839779b151e95afd6)" # 1.9.6
  fetch oboe "$(gh google/oboe 03242e9ef9495e418e6ae83954d239dc9193ec5c)"                    # 1.9.0
  mkdir -p skia # only its license: runtime/image adapts one function
  curl -fsSL --retry 5 --retry-all-errors -o skia/LICENSE https://raw.githubusercontent.com/google/skia/3f8fc145ba678f3bd47af50f8fb51bcde474ef9c/LICENSE
  check skia/LICENSE 5f787c1dee3c56547f09ccc2906ab5f5293c4d8dd6c8654e573216c38e908dbd
fi
echo "IWN_THIRD_PARTY_DIR=$(pwd)"
