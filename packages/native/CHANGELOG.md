# @iwer/native

## 2.10.0

### Patch Changes

- 3c2e577: Release tooling only: `pnpm pack` of @iwer/native now records the bundled template APK in `packager/templates.json` (the step whose absence broke 2.9.1), refuses a template from another version, and warns when it packs without one. No change for users of the package.

## 2.9.2

### Patch Changes

- The npm package packs with its bundled template again. In 2.9.1 the package carried the template APK but its `packager/templates.json` did not name it, so `iwer-native pack` without `--template` (or `$IWER_NATIVE_TEMPLATE`) stopped with "This @iwer/native build pins no template download yet". 2.9.1 with `--template` was not affected.

## 2.9.1

### Patch Changes

- CLI and compat fixes from the native APK device matrix. `pack` and `iwer-native compat` warn about Vite dev-server `/@fs/...` URLs baked into the build (they 404 in the APK, so the app never offers XR), naming the file and the URL and suggesting a relative `base`. `compat --trace` exits 1 when the headless run never reaches XR (the "no XR session" finding is now an error, as is a main thread that hung before XR), since the runtime only shows WebXR content. A feature-detected `WebAssembly.instantiateStreaming` is reported as info, with the same message, by both the static check and `--trace` (the `WebAssembly.instantiate` fallback runs). `run --help` marks the launch extras debug-only (`--inspect`/`--query`: debug builds or release builds packed with `--inspector`; `--inspect-brk`/`--v8-flags`: debug builds only), and `run` prints one warning line when the installed build ignores the extras passed. `install` and `run` without `--serial` (or `$ANDROID_SERIAL`) refuse when several devices are connected, and list their serials. `native.frameRate` accepts 96 and 100 Hz (Quest 3 and 3S) besides 60, 72, 80, 90 and 120. `pack`'s summary lists the manifest's uses-features (for example `com.oculus.feature.PASSTHROUGH (required)`) next to its permissions.
- WebXR depth, haptics and stats fixes from the native APK device matrix.
  - iwer: `session.depthUsage` and `session.depthDataFormat` throw `InvalidStateError` on a session without 'depth-sensing' (WebXR Depth Sensing), in the emulator and in host mode; before, they returned a usage and format (the first preference, or 'cpu-optimized' / 'float32') that the session did not have. `XRFrame.getDepthInformation()` throws `InvalidStateError` on a session whose `depthUsage` is not 'cpu-optimized' (it returned null on 'gpu-optimized' sessions) and outside an animation frame callback. `XRFrame.getDepthInformation()` and `XRWebGLBinding.getDepthInformation()` throw `NotSupportedError` instead of `InvalidStateError` when 'depth-sensing' is not enabled, as the spec and Chromium do.
  - iwer: `GamepadHapticActuator.effects` (`gamepad.vibrationActuator.effects`) lists `['dual-rumble', 'trigger-rumble']`, the effect types `playEffect()` plays (it had none). A 'trigger-rumble' effect now pulses at the strongest magnitude given, `leftTrigger` and `rightTrigger` included.
  - @iwer/native: a required 'depth-sensing' the headset cannot serve in the usage or data format asked for (for example `usagePreference: ['cpu-optimized']`) rejects with a `NotSupportedError` that names the feature, the preference and what the headset offers, instead of IWER's generic "One or more required features are not supported by the device.".
  - @iwer/native: a rejected `offerSession()` is logged once; the grant (auto-grant or `grantSession()`) no longer logs the same rejection a second time as `requestSession()`, and does not ask for permissions a second time.
  - @iwer/native: when a permission denial drops optional features, one warning line names them and the permission they need.
  - @iwer/native: the debug endpoint's `stats` reports the live worker count as top-level `workers` (it was always 0) and the display refresh rate as top-level `refreshRate` (it was always null), and always has `blockedOrigins`, the network origins blocked this session (`[]` when none; the key was missing).

- Runtime fixes from the native APK device matrix:
  - The performance-level manager no longer raises the GPU after a JS-thread stall (a GC pause) or a system stall. It counts missed frames instead of missed display periods, ignores one burst, puts misses the JS thread explains on the CPU, ignores multi-period stalls the JS thread does not explain (`perf.stallsIgnored` in `stats`), and raises the GPU only for steady misses while the JS frames are on time.
  - On Home, the pause line no longer promises that the session stays (`xr: paused (session hidden); it resumes if the app returns, unless the system destroys the activity`), and `activity onDestroy` now says that the page is discarded and the next launch starts a fresh page.
  - A `native.frameRate` the display does not list is no longer requested. The runtime logs a warning that names the rate, the display's rates and the rate in use.
  - A release build launched with extras it ignores (`--query`, `--inspect`, `--inspect-brk`, `--v8-flags`) logs a warning that names them.
  - APKs declare `<horizonos:uses-horizonos-sdk horizonos:minSdkVersion="60" horizonos:targetSdkVersion="60"/>`, so Horizon OS no longer logs "manifest does not specify a minimum HzOS SDK version" on every launch. The packer adds this element to templates that lack it.

- Worker code cache persists across launches: worker preludes and worker scripts are now consumed from
  `<cacheDir>/iwn-worker-code-cache/` on warm launches (before, every launch compiled them again; stats showed only
  misses). `workerStats.codeCache` adds `diskHits` and `diskWrites`. The boot log now names the shader cache that
  applies on Android (the platform's per-app EGL cache; `EGL_ANDROID_blob_cache` is reserved by Android's EGL loader)
  instead of reporting `EGL_ANDROID_blob_cache=0`.

## 2.9.0

### Minor Changes

- New package `@iwer/native`: runs an unmodified WebXR app (IWSDK, three.js) natively on Meta Quest and other Android OpenXR headsets, with no browser. It ships a prebuilt runtime template APK (V8, WebGL 2 over OpenGL ES, OpenXR through IWER host mode, Canvas 2D, Web Audio, workers, fetch and storage), the `iwer-native` CLI (`doctor`, `validate`, `pack`, `install`, `run`) that packs and signs an app's web build into an APK, and a compat checker that lists the web APIs an app uses that the runtime does not have yet. Not every web API is supported; the README's support matrix lists what is.
