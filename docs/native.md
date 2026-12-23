# @iwer/native

`@iwer/native` runs an unmodified WebXR app (IWSDK, three.js) natively on Meta Quest and other Android OpenXR
headsets, with no browser. Its runtime drives the app's WebXR session through IWER's host mode, with V8, WebGL 2
over OpenGL ES, Canvas 2D, Web Audio, workers, fetch and storage underneath, and the `iwer-native` CLI packs and
signs your web build into an APK. The packages are released in lockstep (one version): `@iwer/native` is the shared
core (web platform preludes, runtime sources, config schema, compat checker), `@iwer/native-metavr` the headset host
(the template APK, packer, install/launch and the `iwer-native` CLI; unrelated to Meta's `metavr` CLI), and
`@iwer/native-node` the Node host.

::: warning Experimental alpha, not production ready
This is a very early, experimental release: expect missing web APIs, bugs and breaking changes in any release, and
do not rely on it for apps you ship to users. Not every web API is supported yet. Run `npx -p @iwer/native-metavr iwer-native compat` on your build before you rely on
it, and check the [support matrix](https://github.com/meta-quest/immersive-web-emulation-runtime/tree/main/packages/native#support-matrix).
:::

```bash
npm install --save-dev @iwer/native-metavr
npx iwer-native doctor      # checks Node, adb, the headset and your signing setup
npx iwer-native pack        # web build -> signed APK
npx iwer-native install && npx iwer-native run
```

The [@iwer/native-metavr README](https://github.com/meta-quest/immersive-web-emulation-runtime/tree/main/packages/native-metavr#readme)
covers configuration (the `native` section of `iwsdk.config.json`), signing, the compat checker, debugging and the
full support matrix.
