#!/usr/bin/env bash
set -euo pipefail

pnpm --filter iwer run build
pnpm --filter @iwer/devui run build
pnpm --filter @iwer/sem run build
pnpm --filter @iwer/extension-bridge run build
pnpm --filter @iwer/native run build

rm -f ./*.tgz

cd packages/iwer && pnpm pack && mv ./*.tgz ../../
cd ../devui && pnpm pack && mv ./*.tgz ../../
cd ../sem && pnpm run check:pack && pnpm pack && mv ./*.tgz ../../
cd ../extension-bridge && pnpm pack && mv ./*.tgz ../../
# prepack bundles prebuilt/iwer-native-template.apk (release builds only) and refuses a stale one. Without it this
# tarball has no template and is not publishable: publish with `pnpm release`, or the tarball from build-release.sh --pack.
cd ../native && pnpm pack && mv ./*.tgz ../../

echo "All packages packed successfully."
