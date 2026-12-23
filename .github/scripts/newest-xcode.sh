#!/usr/bin/env bash
# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.
#
# macOS runners: selects the newest Xcode that is not a beta or a release candidate. The images default to an older one,
# and the pinned ANGLE is built upstream with a recent SDK.
set -euo pipefail
apps=${1:-/Applications}
newest=$(find "$apps" -maxdepth 1 -name 'Xcode_*.app' | grep -viE 'beta|candidate|_rc' | sort -V | tail -1 || true)
if [ -z "$newest" ]; then
  echo "::warning::no versioned Xcode under $apps; keeping $(xcode-select -p)"
else
  sudo xcode-select -s "$newest/Contents/Developer"
fi
xcodebuild -version
xcrun --sdk macosx --show-sdk-version
