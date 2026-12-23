# @iwer/angle-linux-x64

The ANGLE bundle [@iwer/native-node](../native-node) renders WebGL with on linux-x64: ANGLE (Vulkan backend, headless) with lavapipe, Mesa's CPU Vulkan driver, and the Khronos Vulkan loader.
An optional dependency of @iwer/native-node selected by `os`/`cpu`, so each host installs only its own.

- `bundle/`: the runtime libraries, `BUNDLE.txt` (pinned upstream commits and toolchains), `BUNDLE.files` (size and
  SHA-256 of each library; the addon checks them before loading and keys its shader cache by them), `include/` (the
  EGL/GLES headers the addon compiles against), `THIRD_PARTY.json` (every component compiled into the shipped files:
  version, SPDX license, source) and `licenses/` (their texts).
- Built from public upstream sources only: `pnpm --filter @iwer/angle-linux-x64 run build` runs
  [packages/angle/build.sh](../angle/build.sh) (see [packages/angle/README.md](../angle/README.md)). CI builds every
  platform and publishes the bundles as release assets pinned by checksum in packages/angle/release.json.
