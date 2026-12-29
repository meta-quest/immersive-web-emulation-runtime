# @iwer/native-node

## 2.11.1

### Patch Changes

- Updated dependencies
  - @iwer/native@2.11.1

## 2.11.0

### Minor Changes

- First release of `@iwer/native-node` (experimental): IWER's native runtime modules (WebGL 2, image decode, Canvas 2D, Web
  Audio, storage) as one Node addon, for headless hosts such as the IWSDK Node runtime. It runs on Node 24 on Linux x64
  (glibc 2.34 or newer), Windows x64 and macOS on Apple silicon (tested on macOS 15, 26 and 27). WebGL renders through
  ANGLE, which comes as an optional package per platform: `@iwer/angle-linux-x64`, `@iwer/angle-win32-x64` and
  `@iwer/angle-darwin-arm64`. npm installs only the one for the machine.

### Patch Changes

- Updated dependencies [de268cf]
- Updated dependencies [7b85460]
  - @iwer/native@2.11.0
