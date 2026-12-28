#!/usr/bin/env bash
# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.
#
# Downloads everything build-release.sh builds the template APK from, at pinned versions: the Android SDK and NDK, V8 and
# the third-party sources (../native/THIRD_PARTY.md). Prints build-release.sh's variables, one NAME=value per line:
#
#   export $(release/fetch-inputs.sh <directory to create>)     Linux x64, about 3 GB
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <directory to create>" >&2
  exit 2
fi
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir "$1"
cd "$1"

get() { # <url> <file> [SHA-256]. Without one, the URL names a git commit.
  mkdir -p "$(dirname "$2")"
  curl -fsSL --retry 5 --retry-all-errors -o "$2" "$1"
  [[ -z ${3:-} ]] || sha256sum --check --quiet <<< "$3  $2" >&2
}

android=https://dl.google.com/android/repository
get $android/build-tools_r35_linux.zip build-tools.zip bd3a4966912eb8b30ed0d00b0cda6b6543b949d5ffe00bea54c04c81e1561d88
get $android/platform-34-ext7_r02.zip platform.zip 5323311cc3e4ad614f0b8053c72b651726f3422448cedd39e48f00737cda8ad0
get $android/android-ndk-r30-linux.zip ndk.zip 753611f410d002cfcd3f3dc2ef49aad532089d3180b436c060a90bf0fcb64df2
mkdir -p sdk/build-tools sdk/platforms
unzip -q build-tools.zip && mv android-15 sdk/build-tools/35.0.0
unzip -q platform.zip && mv android-34 sdk/platforms/
unzip -q ndk.zip
rm ./*.zip

# V8's library and snapshot: an earlier release of this package has them in its template APK, unchanged. For another V8,
# build it as ../native/THIRD_PARTY.md says, put the files where this script can download them, and update everything below.
get https://registry.npmjs.org/@iwer/native-metavr/-/native-metavr-2.11.0.tgz package.tgz \
  7c481f263b3a6b01208b8da70b774453257e7d1408d4b6f44ad0f309004161fb
tar -xzf package.tgz package/prebuilt/iwer-native-template.apk
mkdir v8
(cd v8 && unzip -q ../package/prebuilt/iwer-native-template.apk lib/arm64-v8a/libv8android.so assets/iwn/v8/snapshot_blob.bin)
mv v8/assets/iwn/v8/snapshot_blob.bin v8/
rm -r package.tgz package v8/assets

# The headers and the licence texts of V8 15.5.35.25 and of what is linked into it, at the commits its DEPS names.
# build-release.sh compares the texts with THIRD_PARTY_NOTICES.txt.
source=https://chromium.googlesource.com
v8=712e1808de2d7416f1276d0deb1ee4ac978132b8
get $source/v8/v8/+archive/$v8/include.tar.gz include.tar.gz
mkdir v8/include
tar -xzf include.tar.gz -C v8/include
rm include.tar.gz
while read -r repository commit file; do
  from=$file
  [[ $repository == v8/v8 ]] || from=${file##*/}
  get "$source/$repository/+/$commit/$from?format=TEXT" text
  mkdir -p "$(dirname "v8/$file")"
  base64 -d text > "v8/$file"
done << EOF
v8/v8 $v8 LICENSE
v8/v8 $v8 LICENSE.fdlibm
v8/v8 $v8 LICENSE.strongtalk
v8/v8 $v8 LICENSE.v8
v8/v8 $v8 third_party/inspector_protocol/LICENSE
v8/v8 $v8 third_party/rapidhash-v8/LICENSE
v8/v8 $v8 third_party/siphash/LICENSE
v8/v8 $v8 third_party/utf8-decoder/LICENSE
chromium/deps/icu 6ebb40c594776cc2c21ea14df85a2a89a328b364 third_party/icu/LICENSE
chromium/src/third_party/abseil-cpp 435e7d977fb36fb47854a4c552c0706dad0bd7cf third_party/abseil-cpp/LICENSE
chromium/src/third_party/simdutf f7356eed293f8208c40b3c1b344a50bd70971983 third_party/simdutf/LICENSE
chromium/src/third_party/zlib 285e94b8fa95ad3b7d16b80798ec8dce6febb8c8 third_party/zlib/LICENSE
external/github.com/google/cpu_features 81d13c49649f0714dd41fb56bb246398b6584085 third_party/cpu_features/src/LICENSE
external/github.com/google/highway 2607d3b5b0113992fe84d3848859eae13b3b52c1 third_party/highway/src/LICENSE
external/github.com/Maratyszcza/FP16 782eea126dc5c755827be751a099eb01826175cf third_party/fp16/src/LICENSE
external/github.com/jk-jeon/dragonbox beeeef91cf6fef89a4d4ba5e95d47ca64ccb3a44 third_party/dragonbox/src/LICENSE-Boost
external/github.com/fastfloat/fast_float 34164f547b7df3f5d794ff67e9f885c36819ebfc third_party/fast_float/src/LICENSE-MIT
external/github.com/fastfloat/fast_float 34164f547b7df3f5d794ff67e9f885c36819ebfc third_party/fast_float/src/LICENSE-BOOST
external/github.com/llvm/llvm-project/libc 43a9a99ce4b5a04954090f8a0e74bf2786f59379 third_party/llvm-libc/src/LICENSE.TXT
EOF
rm text

# The options the library was built with that its headers depend on. V8's build writes this file; the source has no copy.
cat > v8/include/v8-gn.h << 'EOF'
#pragma once
#define V8_ARRAY_BUFFER_INTERNAL_FIELD_COUNT 0
#define V8_ARRAY_BUFFER_VIEW_INTERNAL_FIELD_COUNT 0
#define V8_PROMISE_INTERNAL_FIELD_COUNT 0
#define V8_USE_DEFAULT_HASHER_SECRET true
#define V8_COMPRESS_POINTERS 1
#define V8_COMPRESS_POINTERS_IN_SHARED_CAGE 1
#define V8_31BIT_SMIS_ON_64BIT_ARCH 1
#define V8_DEPRECATION_WARNINGS 1
#define V8_DISALLOW_JS_IN_API_INTERRUPTS_IS_CHECKED 1
#define V8_IMMINENT_DEPRECATION_WARNINGS 1
#define V8_HAVE_TARGET_OS 1
#define V8_TARGET_OS_ANDROID 1
#define V8_TARGET_ARCH_ARM64 1
#define CPPGC_CAGED_HEAP 1
#define CPPGC_YOUNG_GENERATION 1
#define CPPGC_POINTER_COMPRESSION 1
#define CPPGC_ENABLE_LARGER_CAGE 1
#define CPPGC_SLIM_WRITE_BARRIER 1
EOF

echo "ANDROID_HOME=$PWD/sdk"
echo "ANDROID_NDK_HOME=$PWD/android-ndk-r30"
echo "IWN_V8_DIR=$PWD/v8"
echo "IWN_V8_SRC=$PWD/v8"
"$here/../../native-node/scripts/fetch-third-party.sh" "$PWD/third_party" --headset # prints IWN_THIRD_PARTY_DIR
