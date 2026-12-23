# @iwer/native-metavr (experimental alpha)

> **Very early, experimental release. Not production ready.** @iwer/native-metavr is an early experiment, published
> so developers can try it and tell us what breaks. Expect missing web APIs, bugs, crashes and breaking changes in
> any release. Do not rely on it for apps you ship to users.
>
> Not every web API is supported yet. The app runs without a browser, so it only gets the web APIs the
> [@iwer/native](https://github.com/meta-quest/immersive-web-emulation-runtime/tree/main/packages/native#readme) runtime implements. Check its [support matrix](https://github.com/meta-quest/immersive-web-emulation-runtime/tree/main/packages/native#support-matrix) and run
> `npx -p @iwer/native-metavr iwer-native compat` on your build before you rely on it. Nothing falls back to a
> browser: an API the runtime lacks is absent, throws a `NotSupportedError` that names the API, or is accepted but
> inert. Commands, config keys and the APK layout may change in any release. Please [report what breaks](#reporting-issues).

@iwer/native-metavr turns an unmodified WebXR bundle (IWSDK, three.js) into a native Android app for Meta Quest and
other Android OpenXR headsets. It is the headset host of [@iwer/native](https://github.com/meta-quest/immersive-web-emulation-runtime/tree/main/packages/native#readme), the shared native runtime core (web
platform preludes, runtime sources, config schema, compat checker), and adds a prebuilt runtime template APK (V8,
WebGL 2 over OpenGL ES, OpenXR with [IWER](https://github.com/meta-quest/immersive-web-emulation-runtime) host mode,
Canvas 2D, Web Audio, workers, fetch), a packer that writes and signs the APK in plain Node, install/launch over adb
and the `iwer-native` CLI. You do not need the Android SDK, NDK, Gradle or a JDK. It is released in lockstep with
@iwer/native (the same version; it depends on exactly that version).

**This package is unrelated to the `metavr` CLI** (`@meta-quest/metavr`, Meta's command-line tool for Quest
devices). The name says where its apps run (Meta VR headsets), nothing more.

## Requirements

- Node.js 20.19+, 22.12+ or 24+.
- A Vite build of your app (`dist/` with an `index.html` that loads a module script).
- To install and run the APK: a Quest in developer mode, connected over USB, and `adb` (Android platform-tools)
  found through `$ADB`, `$ANDROID_HOME/platform-tools` or `PATH`. Run `npx iwer-native doctor` to check your setup.
- For the IWSDK path below: `@iwsdk/core` and `@iwsdk/vite-plugin-dev` **1.2.0 or later** (and `@iwsdk/create`
  1.2.0+ for `--metavr-native`). IWSDK 1.1.0 and earlier reject the `native` key in `iwsdk.config.json`. Until IWSDK
  1.2.0 is published, only apps without IWSDK can be packed (the [plain Vite path](#without-iwsdk)).
- Developed for Quest 3 and Quest 3S (Horizon OS). The runtime is arm64-v8a only.

The `iwer-native` command is the package's bin. In a project that has the package installed, `npx iwer-native ...`
runs it. Without a local install, use `npx -p @iwer/native-metavr iwer-native ...`: a bare `npx iwer-native` would
look up a different, unscoped package name on npm.

## Quick start (IWSDK project)

1. Add the package:

   ```bash
   npm install --save-dev @iwer/native-metavr
   ```

   New projects can opt in when you create them: with `@iwsdk/create` 1.2.0 or later,
   `npm create @iwsdk@latest my-app -- --metavr-native` adds steps 2 and 3 for you (VR, or AR with `--target ar`).

2. Add a `native` section to `iwsdk.config.json`. Only `packageId` is required; every key is listed under
   [Configuration](#configuration-the-native-section-of-iwsdkconfigjson).

   ```json
   "native": {
     "packageId": "com.yourcompany.myapp",
     "appName": "My App",
     "network": { "allow": ["https://cdn.jsdelivr.net"] }
   }
   ```

   The runtime refuses requests to origins outside `network.allow`. The IWSDK starter loads its controller models
   from `https://cdn.jsdelivr.net` (the WebXR input profiles), so keep that entry unless you ship the models
   yourself, and add every other origin your app fetches from. `pack` warns about origins the bundle uses that are
   not listed.

   Add it as a top-level key next to `version`, `scene`, `world` and `dev`. The file is plain JSON: no comments, no
   trailing commas.

   The app has to offer its XR session: the headset has no 2D page where someone could press an "Enter XR"
   button. IWSDK's default (`world.xr.offer` `"always"`) does, so there is nothing to add; do not set it to
   `"none"`.

3. Add the build script to `package.json`:

   ```json
   "scripts": {
     "build:metavr": "vite build --mode metavr && iwer-native pack"
   }
   ```

   The `metavr` mode tells `@iwsdk/vite-plugin-dev` to leave the IWER emulator out of this build. Your
   `dev.emulator.injectOnBuild` setting still applies to normal browser builds. Vite also picks its env files by
   mode: this build loads `.env`, `.env.local`, `.env.metavr` and `.env.metavr.local`, **not** `.env.production`. If your app
   reads values from `.env.production`, copy them to `.env.metavr`. `import.meta.env.PROD` is still `true`.

4. Build the APK:

   ```bash
   npm run build:metavr        # writes dist-metavr/<appName>.apk (debug build, signed with your machine's debug key)
   ```

   In the file name, each run of characters other than letters, digits, `.`, `_` and `-` becomes one `-`
   (`"appName": "IWSDK Showcase"` packs to `dist-metavr/IWSDK-Showcase.apk`); `pack` prints the path.

   `pack` runs the static part of the compat checker first. It fails on an injected WebXR emulator and warns about
   unsupported APIs the bundle calls and about Vite dev-server `/@fs/...` URLs baked into the build (they 404 in the
   APK; build with a relative `base`) (`pack --strict` turns those warnings into errors). `npx iwer-native compat
--trace` also runs the app headlessly and reports what it actually called; it exits 1 when the app never reaches
   XR, since the runtime only shows WebXR content. The `pack` summary lists the manifest's permissions and
   uses-features (for example `com.oculus.feature.PASSTHROUGH (required)` for an AR app).

5. Install and run it on the headset:

   ```bash
   npx iwer-native install     # adb install -r dist-metavr/<appName>.apk
   npx iwer-native run         # launches the app; it enters XR
   # or both at once: npx iwer-native pack --install --run
   ```

6. For a release build, add a `signing` section and set the two password environment variables. Then run
   `npx iwer-native pack --release`, which writes `dist-metavr/<appName>-release.apk` next to the debug APK
   (`npx iwer-native install --release` installs it). See [Signing](#signing).

### Without IWSDK

Other Vite + three.js apps work the same way. Add an `iwsdk.config.json` that contains only the `native` section
(`{ "native": { "packageId": "com.yourcompany.myapp" } }`), make sure nothing injects a WebXR emulator into the
production build, then run `vite build && npx iwer-native pack`.

## Support matrix and known limitations

What the runtime supports, and what it does not yet, is the same for every host: see the [support matrix](https://github.com/meta-quest/immersive-web-emulation-runtime/tree/main/packages/native#support-matrix)
and the [known limitations](https://github.com/meta-quest/immersive-web-emulation-runtime/tree/main/packages/native#known-limitations) of @iwer/native. On the headset, also: each APK carries the
runtime (V8 included), about 47 MB on top of your assets (about 18 MB compressed for download), and this package
bundles the template APK, so `npm install` downloads about 18 MB.

## Troubleshooting

| symptom                                                                                        | what to do                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Invalid IWSDK project manifest` … `unknown property "native"` from IWSDK                      | IWSDK 1.1.0 and earlier do not accept the `native` key. Update `@iwsdk/core` and `@iwsdk/vite-plugin-dev` to 1.2.0 or later.                                                                                                                                                                                                          |
| `pack` fails with `[fail] injected WebXR emulator: a WebXR emulator is bundled into the build` | You built with plain `vite build` while `dev.emulator.injectOnBuild` is on. Use `npm run build:metavr` (`vite build --mode metavr`), or turn `injectOnBuild` off.                                                                                                                                                                     |
| `pack`/`compat` reports an unsupported API                                                     | That API is missing from the runtime and your app calls it. Feature-detect it and take another path, or drop it. `npx iwer-native compat --verbose` shows where the app calls it.                                                                                                                                                     |
| `the template bundled with @iwer/native-metavr … does not match its checksum`                  | The installed package is damaged. Reinstall it (`rm -rf node_modules/@iwer/native-metavr && npm install`).                                                                                                                                                                                                                            |
| `the template bundled with @iwer/native-metavr is missing`                                     | The package was installed without its `prebuilt/` folder. Reinstall it, or pass `--template <apk>`. `npx iwer-native doctor` checks the template.                                                                                                                                                                                     |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE`                                                           | The installed app was signed with a different key (for example a debug build over a release build). Uninstall it first: `adb uninstall <packageId>`.                                                                                                                                                                                  |
| `adb` not found, or no headset listed                                                          | Run `npx iwer-native doctor`. Set `$ADB` or `$ANDROID_HOME`. Put the headset in developer mode and accept the USB debugging prompt inside the headset.                                                                                                                                                                                |
| App never enters XR (its splash and spinner stay up)                                           | Check that `world.xr.offer` is `"always"` (IWSDK's default) or `"once"`, not `"none"`. Read the logs: `adb logcat -v tag \| grep '/iwn'` (every runtime tag starts with `iwn`, e.g. `iwn-gl` for EGL failures).                                                                                                                       |
| App killed while the spatial-data (scene permission) dialog was up, and now it will not launch | The system keeps the dialog open after the app dies and blocks new launches until it is answered. Put the headset on and answer it, or uninstall the app.                                                                                                                                                                             |
| `fetch` to another host fails                                                                  | Add the origin (`https://host[:port]`, no path) to `native.network.allow`.                                                                                                                                                                                                                                                            |
| You need a debugger                                                                            | Run `npx iwer-native run --inspect --forward 9229`, then open `chrome://inspect` in Chrome and add `localhost:9229`. Debug builds only (or `pack --release --inspector`). On the headset the inspector is a socket only adb and the app can open; `--forward` sets up `adb forward tcp:9229 localabstract:<packageId>_devtools_9229`. |
| The inspector does not answer (`@<packageId>_devtools_9229 is still in use` in the log)        | Another debug build is still running in the background and holds the port. Stop it (`adb shell am force-stop <its packageId>`), then run your app again.                                                                                                                                                                              |

## Reporting issues

File issues at <https://github.com/meta-quest/immersive-web-emulation-runtime/issues> with "[native]" in the title. Report security
vulnerabilities privately instead, as [SECURITY.md](https://github.com/meta-quest/immersive-web-emulation-runtime/blob/main/SECURITY.md) describes.
Please include:

- `npx iwer-native --version` and `npx iwer-native doctor --json`;
- the headset model and OS build (`adb shell getprop ro.build.fingerprint`);
- `npx iwer-native compat --json` for your build;
- the log of a failing run: `adb logcat -d -v threadtime > iwn.log` (the whole log: runtime tags all start with `iwn`);
- a minimal project or steps that reproduce it.

Never attach keystores, passwords or `.env` files.

## Configuration: the `native` section of `iwsdk.config.json`

Every key, annotated. `iwsdk.config.json` itself is plain JSON, so drop the comments and trailing commas when you
copy from this block.

```jsonc
{
  "version": "iwsdk.project.v1",
  // … scene, world, dev …
  "native": {
    "packageId": "com.yourcompany.showcase", // required; Android application id
    "appName": "Proto Showcase VR", // default: package.json name (scope stripped)
    "version": "1.2.3", // default: package.json version, else 1.0.0
    "versionCode": 1002003, // default: major*1000000 + minor*1000 + patch
    "icon": "./public/icon.png", // project-relative .png/.webp
    "splash": { "image": "./public/splash.png", "background": "black" },
    // default: on, generated from icon + appName, on "black" ("contextual" for apps that declare passthrough);
    // background "black", "contextual" or "#rrggbb"; false: no image or spinner (the background stays)
    "frameRate": 90, // 60 | 72 | 80 | 90 | 96 | 100 | 120; default: runtime default. Quest 2/Pro offer 60-120
    // without 96/100, Quest 3/3S 72-120 without 60; a rate the headset does not offer keeps the runtime default
    "foveation": { "level": "medium", "dynamic": true }, // or "none" | "low" | "medium" | "high"; default none
    "features": { "handTracking": "required", "planeDetection": true },
    // default: derived from world.xr.features (+ passthrough for AR)
    "permissions": ["android.permission.RECORD_AUDIO"],
    "network": {
      "allow": ["https://cdn.jsdelivr.net", "https://*.example.org"],
    },
    // default: APK assets only; INTERNET is added when non-empty
    "signing": {
      // omit for a debug key (sideloading only)
      "keystore": "../keys/release.p12",
      "keyAlias": "upload",
      "storePasswordEnv": "IWER_NATIVE_STORE_PASSWORD",
      "keyPasswordEnv": "IWER_NATIVE_KEY_PASSWORD",
    },
  },
}
```

Features accept `true`/`"optional"`, `"required"`, `{ "required": bool }` or `false`, and map to manifest entries:
`handTracking` → `com.oculus.permission.HAND_TRACKING` + `oculus.software.handtracking`; `planeDetection`,
`meshDetection`, `hitTest` → `com.oculus.permission.USE_SCENE` + `com.oculus.permission.USE_ANCHOR_API` (Quest offers
the scene extensions only with the latter); `depthSensing` → `com.oculus.permission.USE_SCENE`; `anchors` →
`com.oculus.permission.USE_ANCHOR_API`; `passthrough` → `com.oculus.feature.PASSTHROUGH`; `gazeTracking` →
`com.oculus.permission.EYE_TRACKING` + `oculus.software.eye_tracking`; `camera` → `android.permission.CAMERA` +
`horizonos.permission.HEADSET_CAMERA` + `com.oculus.feature.PASSTHROUGH` + `android.hardware.camera`. A
`<uses-feature>` is `required` if any feature that needs it is. Passthrough turns `immersive-ar` on (the packer
writes `xr.immersiveAr`). The camera feature installs `navigator.mediaDevices`: `getUserMedia({ video })` over the
passthrough cameras, played by a `<video>` through `srcObject`. USE_SCENE, CAMERA and HEADSET_CAMERA are runtime
permissions: the app asks for them with the system dialog when a session (or `getUserMedia`) first needs them, once
per app process, and a denied feature is dropped (optional) or rejects the session (required). A permission the
manifest lacks (a feature left out of an explicit `native.features` while the app still requests it) is never asked
for: the feature is dropped or the session rejects, naming the manifest. (In the alpha the gaze feature is declared
but the runtime does not expose it to WebXR yet; see Known limitations.) Without a `features` key the set is derived
from `world.xr.features` (plus `camera` from IWSDK's `world.features.camera`, or, for a bundle that is not IWSDK,
from a `getUserMedia` call in the dist), so it can include features the alpha does not support yet: an IWSDK app
that asks for gaze tracking (`world.xr.features.gazeTracking`) gets `gazeTracking`, with the eye-tracking permission
and a `pack` warning. Set `native.features` explicitly to leave such features out.

### Launch splash and loading screen

An app takes a few seconds from launch to its first XR frame (V8 starts, the bundle loads, shaders compile). So
that nobody thinks it failed to start, every APK shows its own splash and a spinner while it starts:

1. Horizon OS shows the image as the **system splash** during its launch transition (`pack` writes it to
   `assets/vr_splash.png` and declares `com.oculus.ossplash` in the manifest, as Meta's "Add a Splash Screen"
   documentation describes). Horizon OS draws it on the horizon ahead, so it is only in view with the head roughly
   level, and it fades in about 0.8 s after launch. Before that, Horizon OS shows its own transition for a moment.
2. From the runtime's first frame, about 1 s after launch (0.9-1.3 s in our tests), the runtime shows the **same
   image** with an animated spinner below it. With the head within 30° of level it sits exactly where the system
   splash was (same place and size), so one turns into the other; with the head pitched further (lying down,
   looking at the floor) it appears straight ahead of the eyes instead. It stays put while you look around and
   glides back in front when you look more than 35° away.
3. When the app renders its first XR frame, the splash fades out over the app's scene (about 0.25 s). It comes
   back while a reload boots the page again, and between WebXR sessions (when the page enters its next session at
   once, the scene comes back without fading in again).

Behind the image, `splash.background`:

- `"black"` (default): black behind both, whatever environment the user launched the app from. The loading screen
  covers the whole view with an opaque layer, so nothing the system may show behind an app (passthrough, for
  example) comes through.
- `"contextual"` (the default for apps that declare passthrough: `features.passthrough`, which `world.xr.mode: "ar"`
  implies; refused without it): the user's room for a user whose home is passthrough, black for everyone else, as
  Meta's "Passthrough Loading Screen" documentation describes for mixed reality apps. `pack` declares
  `com.oculus.ossplash.background` = `passthrough-contextual` for the system splash, and the runtime shows the room
  behind its loading screen with a passthrough layer of its own (`XR_FB_passthrough`, which needs the passthrough
  declaration) when the system recommends passthrough (`XR_META_passthrough_preferences`: the user's home is
  passthrough). After a reload or the end of a session it continues what the session showed: black after an
  immersive-vr session. The system splash follows Horizon OS's own decision and the loading screen the system's
  recommendation; in rare cases the two differ (the system splash on the room, then the loading screen on black,
  or the other way round).
- `"#rrggbb"` (or `#rgb`): that colour behind the loading screen; the system splash, which knows only black or
  contextual passthrough, is on black.

The default image is generated at pack time: the app's icon (the launcher icon, or the default one) above
`appName`, white, on transparency, 1024x512. Bring your own with `splash.image`: a PNG, at most 1500x1500 px
(Meta's recommendation), designed to be drawn on black (and on the room, with `"contextual"`). Horizon OS and the
runtime fit it to 20° tall at 6 m (up to 80° wide). `"splash": false` turns off the system splash image and the card
and spinner; until the first XR frame the view shows the background alone.

The validator reports **every** problem with a JSON path, and the errors say what to do: did-you-mean for
misspelled keys and enum values, the underscore form for a package id with `-`, the `android.permission.` prefix
for a bare permission, the origin to use when an allowlist entry has a path. It also checks:

- package id: two or more segments, each starting with a letter, no Java keywords (aapt2 rejects them); warns
  on `com.example.*`;
- versionCode: an integer in 1 … 2,100,000,000;
- splash: `"background": "contextual"` needs passthrough declared (`features.passthrough`, or an AR world);
- network allowlist: origins only (`https://host[:port]`, `*.` only as the whole first label); no catch-all,
  no credentials, no cleartext except `http://localhost` (warning);
- **secrets**: any key that looks like a password/secret/token/PIN (`storePassword`, `keyPass`, …) is an
  error, and so is a `*PasswordEnv` value that is not a valid variable name (someone pasted the password).
  These messages never echo the value. A keystore under `public/`, `dist/` or `dist-metavr/` is an error
  (it would ship inside the app).

`iwer-native validate` and `doctor` also check that `icon`, `splash.image` and `keystore` exist. A missing
`keystore` (and, in `doctor`, unset password variables) is a warning: only `pack --release` needs them.

### Signing

Debug builds (the default) are signed with a per-machine debug key, created on first use in your user config
directory (never in the project). They are for sideloading. `pack --release` signs with the keystore named in
`signing`. The keystore must be PKCS#12 as current tools write it (keytool from JDK 12 or later, Android Studio,
OpenSSL 3), whatever its file extension. Older JKS keystores and PKCS#12 files with 3DES/RC2 encryption are refused;
convert one with keytool from JDK 17 or later, which keeps the same key, so store updates still verify:
`keytool -importkeystore -srckeystore old.jks -destkeystore release.p12 -deststoretype pkcs12`. The passwords come from the environment variables that `storePasswordEnv` and
`keyPasswordEnv` name; never put a password in the config. Without a `signing` section, a release build is signed
with the debug key and the packer warns. The signatures use APK Signature Scheme v2 + v3.

## CLI

```
iwer-native doctor   [--project <dir>] [--json]      Node version, adb, connected headsets, config, signing env, template
iwer-native validate [--project <dir>] [--json]      validate and print the resolved target
iwer-native pack     [--project <dir>] [--release] [--out <apk>] [--template <apk>] [--install] [--run]
                                                     dist/ + template APK -> signed dist-metavr/<appName>.apk
                                                     (--release: <appName>-release.apk)
iwer-native install  [<apk>] [--release] [--serial <id>] [--dry-run]   adb install -r (default: the packed APK)
iwer-native run      [<packageId>] [--serial <id>] [--inspect] [--query <qs>] [--forward <port>] [--dry-run]
                                                     am start -n <pkg>/android.app.NativeActivity + debug extras
                                                     (--inspect/--query: debug builds, or release packed with
                                                     --inspector; --inspect-brk/--v8-flags: debug builds only;
                                                     run warns when the installed build ignores them)
iwer-native compat   [--dist <dir>] [--trace] [--strict] [--verbose] [--json]   web APIs the runtime lacks; pack runs the static part first (--skip-compat)
```

`iwer-native --help` lists every option. In the default APK name, each run of characters other than letters,
digits, `.`, `_` and `-` in `appName` becomes one `-`. adb is found through `$ADB`, then `$ANDROID_HOME/platform-tools`,
`$ANDROID_SDK_ROOT/platform-tools`, then `PATH`. The CLI never sets `ANDROID_SERIAL` or `ADB_SERVER_SOCKET`; pass
`--serial`. With several devices connected, `install` and `run` refuse without `--serial` (or `$ANDROID_SERIAL`)
and list the serials. Exit codes: 0 ok, 1 failure, 2 usage.

### Debug endpoint

Debug builds (and release builds packed with `--inspector`) serve a small JSON-over-WebSocket endpoint next to the
inspector, for scripts and agents: evaluate JS in the page, take an eye-buffer screenshot, read the runtime's stats.
Forward it with `npx iwer-native run --forward 9229` (or `adb forward tcp:9229 localabstract:<packageId>_devtools_9229`),
then connect to `ws://127.0.0.1:9229/host`.

Each request is one text message `{"method": "...", "params": {...}, "id": 1}`; the reply is one text message (always
a single WebSocket frame, however large) with the same `id` and the result, or `{"error": "..."}`. `id` is optional
for one request per connection. Methods:

| method  | params                                                                   | reply                                                                                                                                                                                          |
| ------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eval`  | `expression`, `awaitPromise` (default true), `timeoutMs` (default 30000) | `{result}`: the JSON value (a promise is awaited while frames keep running; values that do not serialise come back as their `String()`), or `{error}` with the message and stack               |
| `shot`  | `eye`: `left`, `right` or `both`; `scale` (default 1)                    | `{png, width, height, frame}`: the app's eye buffer of the next frame as base64 PNG. Passthrough is composited by the system after the app, so in AR the areas the app leaves clear are blank  |
| `stats` | none                                                                     | versions, uptime, boot timeline, fps and refresh rate, session and visibility state, per-frame timing, GC and heap, workers, audio, blocked network origins (`blockedOrigins`, `[]` when none) |
| `info`  | none                                                                     | device model and OS build, runtime/V8 versions, GL renderer, OpenXR runtime, package id and version, native modules                                                                            |

```js
// node, with Node's built-in WebSocket (Node 22+)
const ws = new WebSocket('ws://127.0.0.1:9229/host');
ws.onopen = () =>
  ws.send(
    JSON.stringify({
      method: 'eval',
      params: { expression: 'document.title' },
    }),
  );
ws.onmessage = (e) => {
  console.log(JSON.parse(e.data));
  ws.close();
};
```

## How it works

`pack` copies your `dist/` into the template APK's assets, writes the runtime config, rewrites the binary
manifest (package, label, icon, version, permissions), aligns and signs. The template is the same for every app
and ships inside this package (`prebuilt/iwer-native-template.apk`); its SHA-256 is pinned in
`packager/templates.json` and checked on every pack. The template is built from @iwer/native's runtime and web
sources at the same version, so the preludes in the APK are the ones @iwer/native ships.

## Licenses

MIT (see [LICENSE](LICENSE)). The template APK, and so every APK packed from it, contains third-party software
(V8, ICU, the OpenXR loader, FreeType, HarfBuzz, Oboe, libvorbis, stb, Roboto and others). Their notices are in
[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) and inside the APK at `assets/iwn/licenses/`. If you distribute
your app, distribute these notices with it.
