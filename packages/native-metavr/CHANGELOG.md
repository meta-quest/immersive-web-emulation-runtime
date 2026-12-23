# @iwer/native-metavr

## 2.11.0

### Minor Changes

- de268cf: The headset APK packer and the `iwer-native` command move from `@iwer/native` to the new `@iwer/native-metavr`.
  `@iwer/native` is now the shared core of the native runtimes, so installing it no longer downloads the APK template.

  To keep building APKs, replace the package at the same version: `npm uninstall @iwer/native`, then
  `npm install --save-dev --save-exact @iwer/native-metavr`. Your scripts (`iwer-native pack`), the `native` section of
  `iwsdk.config.json` and your signing keys stay the same. Until you do, `iwer-native` from `@iwer/native` stops and
  prints these commands. Code that imported `runCli`, `runDoctor` or `EXIT` from `@iwer/native` imports them from
  `@iwer/native-metavr`.

### Patch Changes

- Update stb_image to 2.34.
- Updated dependencies [de268cf]
- Updated dependencies [7b85460]
  - @iwer/native@2.11.0
