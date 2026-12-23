#!/usr/bin/env bash
set -euo pipefail

# Usage: scripts/build-tgz.sh [--with-native-node]
#
# --with-native-node also packs @iwer/native-node with the addon for the running Node (prebuilds/<platform>-<arch>/
# node-<abi>/iwn_native.node) and this platform's ANGLE bundle package, @iwer/angle-<platform> (an optional dependency
# of @iwer/native-node; packages/angle-<platform>/bundle must hold a bundle: packages/angle/build.sh). With
# IWN_THIRD_PARTY_DIR set the addon is rebuilt from source into an empty prebuilds/ first, against that bundle's
# headers (or IWN_ANGLE_DIR's); without it the existing prebuild for this Node's ABI is packed (and must exist). The
# packages' prepack checks refuse an incomplete prebuilds/ or bundle. Install the three tarballs (native, native-node,
# angle-<platform>) together; they are released in lockstep (scripts/lockstep.mjs).
WITH_NATIVE_NODE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --with-native-node) WITH_NATIVE_NODE=1 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
  shift
done

pnpm --filter iwer run build
pnpm --filter @iwer/devui run build
pnpm --filter @iwer/sem run build
pnpm --filter @iwer/extension-bridge run build
pnpm --filter @iwer/native run build
pnpm --filter @iwer/native-metavr run build

if [ "$WITH_NATIVE_NODE" = 1 ]; then
  if [ -n "${IWN_THIRD_PARTY_DIR:-}" ]; then
    rm -rf packages/native-node/prebuilds
    pnpm --filter @iwer/native-node run build
  else
    echo "IWN_THIRD_PARTY_DIR is not set: packing the existing @iwer/native-node prebuild for Node $(node -p process.versions.node)."
    pnpm --filter @iwer/native-node run build:ts
  fi
fi

rm -f ./*.tgz

cd packages/iwer && pnpm pack && mv ./*.tgz ../../
cd ../devui && pnpm pack && mv ./*.tgz ../../
cd ../sem && pnpm run check:pack && pnpm pack && mv ./*.tgz ../../
cd ../extension-bridge && pnpm pack && mv ./*.tgz ../../
# @iwer/native: the shared core (preludes, runtime sources, config, compat); it never carries the template APK.
cd ../native && pnpm pack && mv ./*.tgz ../../
# @iwer/native-metavr: the headset host. Its prepack bundles prebuilt/iwer-native-template.apk (release builds only) and
# refuses a stale one. Without it this tarball has no template and is not publishable: publish with `pnpm release`, or
# the tarball from native-metavr/release/build-release.sh --pack.
cd ../native-metavr && pnpm pack && mv ./*.tgz ../../
if [ "$WITH_NATIVE_NODE" = 1 ]; then
  # Its dependency on @iwer/native becomes the exact version packed above; install both tarballs together.
  cd ../native-node && pnpm pack && mv ./*.tgz ../../
  # This platform's ANGLE bundle package (its prepack checks the bundle: packages/angle/build.sh, or a downloaded
  # release bundle, fills packages/angle-<platform>/bundle).
  cd "../angle-$(node -p 'process.platform + "-" + process.arch')" && pnpm pack && mv ./*.tgz ../../
fi

echo "All packages packed successfully."
