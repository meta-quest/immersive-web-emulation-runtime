# iwer

## 2.11.1

## 2.11.0

### Minor Changes

- 2fa4fa3: Remote control for hosts that own time (IWSDK's agent-controlled time).
  - `XRDeviceOptions.releaseTimeoutMs`: how long `device.remote` stays captured once nothing is queued before control goes back to manual (default 30000, at most 2147483647). `null` never releases on a timer; the device stays captured until `forceRelease()`. `RELEASE_TIMEOUT_MS` reports the timeout (`Infinity` when disabled) and `releaseTimeoutMs` the setting.
  - Target names as positions: `position` in `set_transform` and `animate_to`, and `target` in `look_at`, take a target name the page's target resolver knows (`remote.setTargetResolver`, the one `run_sequence` uses) instead of `{x, y, z}`, placed at the centre of the target's box. `animate_to` looks the name up every frame, so the device follows a moving target. An unknown name fails when the command is sent and lists the closest names; the message now points at `list_targets` (`iwsdk xr list-targets`), for `run_sequence` too. The resolver's context (`TargetResolveContext`) can name any device.
  - `animate_to.rotate: {axis: 'x'|'y'|'z'|[x, y, z], degrees}` turns relative to the orientation at the start, about an axis in the device's own frame. The angle is interpolated, so 270° turns 270° and 360° makes a full turn back to the start. Right-handed (positive is counter-clockwise looking from the axis tip); combines with `position`, not with `orientation`.
  - `animate_to.moves: [{device, position?, orientation?, rotate?, anchor?, buttons?}, …]` moves several devices in one queued action, in lock-step; each device once, and not with `device`. It resolves with `{moves: [{device, position, orientation}], actualDuration}`.
  - `animate_to.buttons: [{index, value, touched?}]` (controllers; per move with `moves`) writes `set_gamepad_state` buttons in the frame the motion ends, e.g. releasing squeeze at the end of a throw.
  - Device id `head` is an alias of `headset`.
  - The method catalog (`iwer/lib/remote/catalog.js`) describes the new parameters (`animate_to` no longer requires `device`; pose devices list `head`), and `@iwer/extension-bridge`'s `xr_animate_to`, `xr_set_transform` and `xr_look_at` take them.

  An exception thrown by an XR animation frame callback is reported as WebXR says ("report the exception"): through `reportError()` where the host has it, so the window `error` event fires and error tracking sees it, instead of only `console.error`. The other callbacks of the frame still run. Without `reportError()` it still goes to `console.error`.

## 2.10.0

### Minor Changes

- 26e4db8: Emulate the WebXR/WebGPU binding. Emulated sessions grant a requested `webgpu` feature for immersive sessions when `navigator.gpu` exists (independent of the device config), and never grant `layers` alongside it: a required `webgpu` drops an optional `layers` (and rejects a required one), a required `layers` drops an optional `webgpu`, and when both are optional `webgpu` wins. `installRuntime` installs `XRGPUBinding` and `XRGPUSubImage` (replacing a browser's own `XRGPUBinding`, which cannot bind an emulated session). `XRGPUBinding.createProjectionLayer` accepts the preferred canvas format, its `-srgb` variant and `rgba16float`, and returns a projection layer backed by a two-layer GPU texture array, one eye per layer; IWER presents it in a canvas of its own after the frame callbacks, both eyes side by side in stereo (the per-eye size is fixed at creation, so toggling stereo afterwards letterboxes or pillarboxes the view until the layer is recreated), and destroys the layer's textures when the session ends. This lets three.js `WebGPURenderer` (r187+) render emulated XR sessions on its WebGPU backend. As an IWER extension, `XRGPUProjectionLayer.presentationCanvas` exposes the canvas IWER presents the layer in (useful for screenshots and tests); it is not part of the WebXR API.

  Use `device.supportsWebGPUXR` after `installRuntime()` to check whether this device can bind immersive WebGPU sessions. The package version and the browser’s own `XRGPUBinding` do not establish support.

## 2.9.2

## 2.9.1

### Patch Changes

- WebXR depth, haptics and stats fixes from the native APK device matrix.
  - iwer: `session.depthUsage` and `session.depthDataFormat` throw `InvalidStateError` on a session without 'depth-sensing' (WebXR Depth Sensing), in the emulator and in host mode; before, they returned a usage and format (the first preference, or 'cpu-optimized' / 'float32') that the session did not have. `XRFrame.getDepthInformation()` throws `InvalidStateError` on a session whose `depthUsage` is not 'cpu-optimized' (it returned null on 'gpu-optimized' sessions) and outside an animation frame callback. `XRFrame.getDepthInformation()` and `XRWebGLBinding.getDepthInformation()` throw `NotSupportedError` instead of `InvalidStateError` when 'depth-sensing' is not enabled, as the spec and Chromium do.
  - iwer: `GamepadHapticActuator.effects` (`gamepad.vibrationActuator.effects`) lists `['dual-rumble', 'trigger-rumble']`, the effect types `playEffect()` plays (it had none). A 'trigger-rumble' effect now pulses at the strongest magnitude given, `leftTrigger` and `rightTrigger` included.
  - @iwer/native: a required 'depth-sensing' the headset cannot serve in the usage or data format asked for (for example `usagePreference: ['cpu-optimized']`) rejects with a `NotSupportedError` that names the feature, the preference and what the headset offers, instead of IWER's generic "One or more required features are not supported by the device.".
  - @iwer/native: a rejected `offerSession()` is logged once; the grant (auto-grant or `grantSession()`) no longer logs the same rejection a second time as `requestSession()`, and does not ask for permissions a second time.
  - @iwer/native: when a permission denial drops optional features, one warning line names them and the permission they need.
  - @iwer/native: the debug endpoint's `stats` reports the live worker count as top-level `workers` (it was always 0) and the display refresh rate as top-level `refreshRate` (it was always null), and always has `blockedOrigins`, the network origins blocked this session (`[]` when none; the key was missing).

## 2.9.0

### Minor Changes

- Host mode: anchors from the host. New optional `XRHostBackend` hooks (`createAnchor`, `getAnchorPose`, `deleteAnchor`, `persistAnchor`, `restoreAnchor`, `erasePersistentAnchor`, `getPersistentAnchors`) let a native host keep a session's anchors: `XRFrame.createAnchor` (and `XRHitTestResult.createAnchor`) asks the host for an anchor in the base space, each `anchorSpace` takes the host's pose every frame and has none while the host cannot locate it, `anchor.delete()` and the end of the session release the host's anchors, and persistent anchors work as in Quest Browser (`requestPersistentHandle`, `persistentAnchors`, `restorePersistentAnchor`, `deletePersistentAnchor`; a delete while the same UUID is being restored rejects with `InvalidStateError`, UUIDs compare in lower case, and a host anchor's `requestPersistentHandle` rejects with `InvalidStateError` once its session ended). An anchor deleted before the frame that would hand it over rejects its promise. In host mode every anchor call on a session without the `anchors` feature rejects with `NotSupportedError`, anchors created without the hooks now settle at the next frame, and `XRAnchor` / `XRAnchorSet` are installed as globals. The emulator is unchanged.
- Host mode: GPU depth sensing (WebXR Depth Sensing, 'gpu-optimized'). A host declares what it offers in `XRHostBackend.depthSensing` (`usages`, `dataFormats`); a session that asks for 'depth-sensing' then gets the first usage and data format of its `depthSensing` preferences the host offers (required: `NotSupportedError` when there is none, optional: dropped), and `session.depthUsage` / `depthDataFormat` report them. Each visible frame IWER reads `XRHostBackend.getDepth()` (a texture array with one layer per view, its size, clip planes, `rawValueToMeters` and each depth view's pose and FOV) and `XRWebGLBinding.getDepthInformation(view)` returns an `XRWebGLDepthInformation` for that eye: the host's texture (the same object every frame), `textureType` 'texture-array', the eye's layer as `imageIndex`, and the new `projectionMatrix` and `transform` of the depth view the image was sensed from (null in the emulator). With `XRDepthStateInit.matchDepthView` (default true) and a host that implements the new `XRHostBackend.reprojectDepth(depth, matrices)`, the depth is laid out in each render view instead (IWER passes, per view, the matrix from the render view's clip space to the depth view's), and the depth information carries the view's own projection and transform, as in Chromium. `XRDepthDataFormat` gains 'unsigned-short'; `negotiateHostDepth` is exported from `iwer/host`; host mode installs `XRWebGLDepthInformation` as a global. A `getDepth` that throws is reported as `host-hook` and the frame has no depth. Hosts without `depthSensing` behave as before.
- Host input: `XRHostInputMode.HandPointer` lists a tracked hand used as a pointer (a session without `hand-tracking`) as browsers do: the hand profiles and the hand gamepad, no `hand`, the palm pose standing in for the grip. `XRHostInput.getHandPointer()` returns its source.
- Host mode hit test: `requestHitTestSource` works in host mode and hit-tests the planes and meshes the host reports through `getPlanes` / `getMeshes` (read for hit test also when the session has no plane or mesh detection), nearest first, with +Y along the surface normal. As in Quest Browser, mesh triangles are hit on their front face only, and a source without `entityTypes` hits the global mesh alone when the room has one, else the planes; a large mesh's bounding-volume tree is built a slice per frame (`XRHostHitTest.buildBudgetMs`), the mesh left out until it is ready. Host-mode frames do not keep the results of cancelled sources; `getHitTestResultsForTransientInput` throws `InvalidStateError` for a cancelled source. Adds `requestHitTestSourceForTransientInput` / `XRFrame.getHitTestResultsForTransientInput` (`XRTransientInputHitTestSource`, `XRTransientInputHitTestResult`), installs `XRRay` and the hit-test interfaces as globals in host mode, and exports `overwriteTransformMatrix` from `iwer/host`. `new XRRay()` now applies the IDL defaults to members left out of its origin and direction dictionaries (`new XRRay({}, { x: 0, y: -1, z: 0 })` no longer throws). The emulator's SEM hit test is unchanged.
- Host mode: WebXR Layers quad and cylinder layers. `XRWebGLBinding.createQuadLayer` / `createCylinderLayer` (layouts `mono`, `stereo`, `stereo-left-right`, `stereo-top-bottom`; `texture` and `texture-array`; `isStatic`, `clearOnAccess`) give each layer a host swapchain of its own (`XRHostBackend.beginSwapchain` with `options.layer`, answered with an `id`), and `getSubImage(layer, frame, eye)` returns the view's sub-image with the layer texture the host provides (`getLayerColorTexture`). `XRQuadLayer` and `XRCylinderLayer` keep `space`, `transform` (a copy of the one given), their shape, `blendTextureSourceAlpha` (true by default, as in Chromium and the Layers polyfill) and `needsRedraw` (false once the frame the layer was drawn in is over; a static layer can be drawn whole in that frame); `destroy()` calls `releaseSwapchain`. A mono `texture-array` layer asks the host for a one-layer texture array (`options.textureType`). Once per frame the host receives the session's layer list in `renderState.layers` order (`submitLayers`): each layer's pose in the base space (or the viewer space for a head-locked layer), its shape (a quad's full size: WebXR's `width`/`height` are half-extents, as in Quest Browser) and whether the page drew it. Emulated sessions are unchanged.

## 2.8.0

### Minor Changes

- Add `XRDevice.frameClearEnabled` (also an `XRDeviceOptions` field) to turn off the per-frame base-layer clear in immersive sessions. It defaults to `true`, so behavior is unchanged unless a host opts out, for example a headless automation browser that draws only on demand.
- Add `XRDevice.shouldDrawEnvironment` (also an `XRDeviceOptions` field) so a host can skip drawing the synthetic environment on frames it does not need. IWER calls it once per immersive-ar frame, after the app's frame callbacks; returning `false` skips that frame's environment draw while the environment keeps updating. It defaults to `null`, which draws every frame. `@iwer/sem` now splits `render()` into `update()` and `draw()`, which IWER calls before and after the app's callbacks; `render()` still does both.
- New `iwer/host` entry point for native hosts: the WebXR implementation and the host contract without the modules only an emulator in a browser needs (RemoteControlInterface, ActionRecorder / ActionPlayer, the native WebXR override and the WebXR Layers polyfill). Its `XRDevice` is the shared device model (`XRDeviceBase`): `device.remote` is null, `createActionPlayer` throws `NotSupportedError` and `installRuntime({ polyfillLayers: true })` only warns. Import it as `iwer/host` from bundlers and TypeScript; under Node's ESM loader import `iwer/lib/host.js`. Prebuilt bundles: `build/iwer-host.module.js` and `.min.js`. The main `iwer` entry is unchanged.
- Host input: a native host can drive IWER's input sources from real tracking. `device.enableHostInput(options)` returns an `XRHostInput` with one `XRHostInputState` per hand (typed arrays the host rewrites before every frame: mode, target ray, grip, palm, buttons, axes, 25 hand joints). IWER derives the `XRInputSource`s, gamepads, hand joints, `inputsourceschange` and select/squeeze events from it; `disableHostInput()` returns to the emulated controllers and hands. See `HOST-INPUT.md` for the contract.
  - `XRFrame.getPose` and `getJointPose` return `null` for a space that is not tracked (as in the WebXR IDL); `fillPoses` and `fillJointRadii` write NaN for it and return `false`. `getPose` is now typed `XRPose | null`.
  - Gamepad haptics: `GamepadHapticActuator.pulse` reaches the host through `onHaptic`; `playEffect('dual-rumble' | 'trigger-rumble')` and `reset()` are added.

- Host mode: `new XRDevice(config, { host })` with an `XRHostBackend` lets a native XR runtime drive IWER. The host calls `device.runHostFrame(frame)` once per displayed frame with that frame's predicted time, per-eye poses and asymmetric fields of view, and the swapchain image to render into; IWER runs the page's XR callbacks (and, through the backend, the window's animation frame) before returning. The device creates no DOM and emulates no headset pose.
  - Rendering: `XRWebGLLayer` renders side by side into the host's swapchain, and `XRWebGLBinding.createProjectionLayer` (texture or texture-array) gives three.js real projection layers; `renderState.layers`, fixed foveation and `passthroughFullyObscured` are supported.
  - Reference spaces: `local`, `local-floor` and `bounded-floor` (`XRBoundedReferenceSpace` with the stage outline) follow the host's spaces; a host recentre fires `reset` on requested and offset spaces. `getOffsetReferenceSpace` accepts an `XRRigidTransform`.
  - Frame rate (`updateTargetFrameRate`, `frameratechange`), visibility, plane and mesh detection from the host, and `XRSession.trackedSources`.
  - Exceptions thrown during a host frame go to `XRHostBackend.reportError` with their source (`xr-frame-callback`, `window-frame`, `layer`, `host-hook`); the other callbacks still run.
  - A required feature the device lacks now rejects `requestSession` with a `NotSupportedError` DOMException.

### Patch Changes

- Host input: a hand is listed only while its wrist is tracked (`jointValid` of the wrist is 1). A hand without a tracked wrist is not tracked (WebXR Hand Input), so `mode = Hand` lists nothing until the wrist is valid again, and the hand comes and goes with `inputsourceschange`, as browsers do. Horizon OS can report a hand it does not see with an aim pose and no joints; listed, such a hand made apps aim and raycast with it every frame.
- Host mode hot path: steady host frames allocate almost nothing (about one heap number per frame without hand tracking, down from 0.7 to 1.9 KB) and run 35 to 55% faster in the bundled benchmark (`pnpm --filter iwer run bench`). Spaces cache their world and inverse matrices per frame, pose objects are reused and rewritten, and input sources, callback lists and plane/mesh sets are updated in place. The emulator path gets slightly faster too; public typings are unchanged.

## 2.7.0

### Minor Changes

- Hand motion primitives for remote control (see the new "Scripting Hand Interactions" guide):
  - `anchor` on `set_transform` / `animate_to` places a point of the hand (`index-tip`, `grasp`, `wrist`, `grip`, `thumb-tip` or any WebXR joint) at `position` and pins it there: the point stays put while the hand changes pose or pinches. `grasp` is where the thumb and index tips meet in a full pinch, so placing it on an object and pinching closes both tips onto it.
  - Hand orientation by direction: `{ fingers, palm }` or `{ fingers, thumb }` (vectors or names such as `forward`, `up` and `toward-head`), or `'auto'` for a relaxed reach from the shoulder.
  - `set_select_value` and `set_hand_pose` take `duration` and `easing` to ramp the pinch or fade between poses; `animate_to` takes `easing` (`linear`, the default, or `minimum-jerk`).
  - `get_hand_state` (MCP `xr_get_hand_state`) reads a hand's pose, finger blends, pose fade, pinch, pressed state, pin, key joint positions and directions; `get_device_state` reports each hand's `poseId` and `pinchValue`, and `set_device_state` accepts them.
  - `XRHandInput` gains `beginPoseTransition()`, `poseTransitionProgress`, `poseTransitionFrom`, `setPin()`, `pin`, `anchorOffset()`, `wristRotation()` and `handAxes()`.
  - New parameters need a hand the app can see (hand input mode, connected, `hand-tracking` enabled), checked when the command reaches the head of the queue; commands without them behave as before.

  Behaviour changes:
  - Every remote position, orientation and direction, given or reported, is relative to the XR origin: the app's first reference space that is not `viewer`. This is unchanged for `local-floor` and `bounded-floor` apps. With a `local` space, `set_transform`, `get_transform`, `get_device_state`, `set_device_state` and the results of `look_at` and `animate_to` used GlobalSpace before. The `set_device_state` reset without a state still uses the floor frame.
  - A pinch now closes only the thumb and index, relative to the palm, keeping bone lengths; the wrist, the grip space and the other fingers keep the pose (before, every joint and the grip moved toward the captured `pinch` skeleton, and the wrist shifted 2.5 cm).
  - The right hand's grip space is mirrored from the left-hand data like its joints; it was about 6 cm off toward the thumb.
  - `select` on a hand closes the pinch over 0.1 s before the hold and opens it over 0.1 s after.
  - `animate_to` starts from where the device is when the animation starts, not when it was sent, and a frame's time left over after a timed command finishes goes to the next one.
  - Remote control letting go of the device (the release timeout, `forceRelease()`, any switch to manual control), the session ending and the queue watchdog drop pins and stop pose fades and ramps where they are. The DevUI picks up the device's final pose when remote control ends.
  - The `DurationAction` type is replaced by `TickAction` (`DurationAction` remains as a deprecated alias).
  - MCP: `CATALOG_VERSION` is 5. `xr_set_transform`, `xr_animate_to`, `xr_set_select_value`, `xr_set_hand_pose`, `xr_set_device_state` and `xr_get_hand_state` reject unknown parameters (top level and nested) instead of silently dropping them, and quaternion / euler objects no longer accept extra keys.

- Add a library of base hand poses (open, flat, fist, thumbs-up, finger-gun, peace, three, four, ok, rock, call, pinch-middle, pinch-ring, pinch-pinky, tripod, key-pinch, grip, claw, hook, cup) built on the captured Quest skeleton, and per-finger pose blending through `XRHandInput.setFingerPose()`. The DevUI pose stepper and hotkey cycle through `default`, `point`, `fist`, `open` and `thumbs-up` (`pinch` is left to the pinch control), and the label shows a pose set through remote control, with `*` for finger blends. `xr_set_hand_pose` lists the poses with a short description of each, notes that poses never select, accepts per-finger overrides, and rejects unknown pose ids.
- Hand microgestures, laid out as Quest Browser reports them (see "Microgestures" in the Scripting Hand Interactions guide):
  - The hand gamepad has the `xr-standard` mapping with 10 buttons: the pinch on button 0 (select, as before), empty slots on 1 to 3, the menu gesture on 4 and Quest's thumb microgestures on 5 to 9 (swipe left, right, forward, backward, and thumb tap). Only the pinch fires session events. `XRHandInput.updateGestureButton()` writes the others.
  - `microgesture { device, gesture }` (MCP `xr_microgesture`) swipes or taps the thumb on the side of the curled index finger and, as the thumb lifts, presses the gesture's button for 35 ms (always for at least one frame). A hand not in the new `microgesture` pose takes it first (0.25 s), letting go of a light pinch; a hand that is selecting must let go first. Remote control letting go mid-gesture returns the thumb and lifts the button.
  - `run_sequence` takes `{ microgesture }` steps and reports them in `events` by gesture name, from the hand's own button edges; a dry run lists them as `microgesture` segments.
  - `XRHandInput.thumbMotion` shows a thumb movement on top of the pose; the new `microgesture` pose is in `BUILTIN_HAND_POSE_IDS`.
  - MCP: `CATALOG_VERSION` is 5; `xr_microgesture` rejects unknown parameters.

  Behaviour change: the hand gamepad's `mapping` is now `'xr-standard'` (was `''`) and it has 10 buttons (was 1). Button 0 is unchanged, and hand recordings made before still replay. In native override mode hand sources still publish no gamepad, so pages don't see the gesture buttons there.

- `run_sequence` runs a whole hand interaction in one call (see "Sequences" in the Scripting Hand Interactions guide): `device.remote.runSequence()`, MCP `xr_run_sequence`.
  - Steps place the hand by an anchor at a named target or a position (XR origin, or relative to the head or the floor under the body), press targets with the index fingertip (`press`), pinch on arrival, set a held object down on a surface, fade poses and turn the hand. Each move is one smooth arc (`approach` / `depart` come straight in and lift straight off), the head turns to each target first (`gaze`), the body leans toward low targets and steps closer to ones out of reach (`body`, or a step's own `body` move), and the other hand rests by the hip (`idleHand`).
  - Every step property can be timed within its step (`{ value, start, end, easing }`); `duration: 'auto'` (the default for moves) scales with the path, the wrist turn and pose changes. Each step's end is shown for a frame and the frame's leftover time carries over, so uneven frame rates give the same motion; a press keeps the fingertip in touch for at most 0.35 s of sequence time.
  - The page resolves target names with `device.remote.setTargetResolver({ resolve, list? })`; `list_targets` (MCP `xr_list_targets`) lists them. Targets are resolved when the sequence is sent and again when their step starts; listed boxes are also obstacles the hand arcs over.
  - Sequences are validated before anything moves (strict keys, every error naming its step, targets, reach with `body: 'fixed'`, and the time budget: the sequence plus everything queued ahead must fit 25 s), need a live hand when they reach the head of the queue, and give up 28 s after they were sent. `dryRun: true` returns the expanded plan without moving.
  - The result reports the steps' times, the select events the app saw (from the hand's own button edges, in native mode too), each press's real contact time, warnings and the final hand state; a failed step reports `failedStep` and `reason`.
  - `cancel_sequence` (MCP `xr_cancel_sequence`) stops a running sequence at once, leaving the pinch as it is; `forceRelease()`, the session ending and the queue watchdog also stop one, and it resolves with its partial result instead of rejecting.
  - `iwer/lib/remote/catalog.js` publishes JSON Schema for the parameters of every remote method (`REMOTE_METHOD_SCHEMAS`), for tool hosts; the extension bridge's schemas are tested against it.
  - MCP: `CATALOG_VERSION` is 5; the new tools reject unknown parameters, top level and nested.
  - Types: `RunSequenceParams`, `SequenceStep`, `SequenceResult`, `SequencePlan`, `TargetResolver`, `ResolvedTarget` and friends are exported; `TickAction` gains optional `abort`, `estimateMs` and `elapsedMs`.

- Select and squeeze events follow the WebXR order: `selectstart` on press, then `select` and `selectend` on release (previously `select` fired with `selectstart` on press). The emulated runtime, the native override and ActionPlayer replays share one button-edge path, so the gamepad `pressed` flag and the events always change on the same frame.

  Behaviour changes:
  - A hand selects when its pinch reaches 0.9 and lets go at 0.7 (`XRHandInputConfig.pinchThresholds`, which must satisfy `0 < release < press <= 1`), so a partial pinch such as `set_select_value 0.5` no longer selects, and the gamepad `pressed` flag follows the same levels.
  - Cancelling an interaction (`forceRelease`, the `set_device_state` reset, `setPinchValueImmediate(0)` / `setButtonValueImmediate(…, 0)` on a held button, an ActionPlayer loop, seek, restart or stop mid-press, or a recording that ends mid-press) fires `selectend`/`squeezeend` without `select`/`squeeze`. An input source that disconnects or leaves the primary input mode mid-press does the same, before `inputsourceschange`. A cancelling immediate write keeps the value it asked for (a partial pinch stays partial), and a press written while a cancel is still to be reported waits for the next frame.
  - Buttons held when a session ends start the next session released, with no events.
  - Recorded hand pinches now fire select events on replay, and a replay only ends actions whose start it sent.
  - `set_select_value` rejects out-of-range and NaN values instead of warning and reporting success.
  - Remote control rejects queued commands only when no frame arrives for `ACTION_TIMEOUT_MS`, and then also cancels held buttons; a long animation no longer times out the commands behind it. A press and the release queued behind it always land on different frames (a second write to the same device waits for the next frame; writes to different devices share one), `set_input_mode`, `set_connected` and `set_device_state` end the queue's work for their frame, and one stalled frame advances remote control by at most 100 ms.
  - DevUI: a gaze click whose release is still waiting for the next frame stays a click (`select` + `selectend`) when the window blurs, remote control takes over, or the gaze mode or commit hand changes; a gaze press still held at that moment is cancelled.
  - The `xr_select` and `xr_set_select_value` tool descriptions give the WebXR event order and the hand pinch levels.

## 2.6.0

### Minor Changes

- Add eight built-in GLTS rooms to `@iwer/sem` (`sunlit_living_room`, `home_office`, `conference_room`, `open_office`, `kitchen`, `bedroom`, `music_studio`, `open_studio`), each within Quest's 10 x 10 m room-scan limit and reported like a scanned room. `sem.environments` lists them first and `sem.environmentInfo(id)` tells rooms, added environments and legacy scans apart; the DevUI environment menu lists the room captures under "Legacy scans". The iwer `SyntheticEnvironmentModule` interface gains an optional `environmentInfo`. The rooms add about 0.3 MB to the package (2.8 MB packed); apps load only the room they pick.
- Add GLTS environments: `sem.addEnvironment(id, url)` registers a `.glts` file (a procedural, possibly dynamic three.js scene) that `loadDefaultEnvironment(id)` loads like the built-in captures, and `sem.environments` lists both; the DevUI environment menu now shows that list. Meshes tagged with `userData.xrPlane` / `userData.xrMesh` become XRPlanes / XRMeshes, and the DevUI plane / bounding-box / mesh toggles work for these environments. Like a scanned room on Quest, a GLTS environment also reports its static geometry as one 'global mesh' XRMesh (tag moving objects with `userData.xrGlobalMesh = false`), and hit tests ignore invisible detection proxies. Plane and mesh spaces now follow moving objects, and `lastChangedTime` no longer changes every frame. The iwer `SyntheticEnvironmentModule` interface gains optional `addEnvironment` and `environments` members, so modules without GLTS support still fit. `@drawcall/glts` needs Node 22.18+ to install.

### Patch Changes

- Fix room understanding for the built-in captures: `XRPlane.orientation` now follows the plane's normal (screens were reported as horizontal) and updates, with `lastChangedTime`, when a plane turns between horizontal and vertical, captured planes report normals facing into the room (they pointed out of it, so floors faced down), and office_large's room mesh is reported as 'global mesh'. `@iwer/sem` also ships each capture once instead of four times (no JSON copies in `lib/`, and the prebuilt bundles fetch captures instead of embedding them), shrinking the package from 7.4 MB to 2.5 MB.

## 2.5.0

### Minor Changes

- Add continuous gaze input emulation to the full and native WebXR runtimes,
  including an additive native gaze-only mode, gaze-plus-pinch DevUI controls,
  gaze-aware remote-control contracts, and native session-offer interception so
  gaze remains attached across automatic re-entry and page reloads.
- Add a measured Meta VR Glasses field-of-view mask for desktop XR testing, an in-page
  DevUI comparison toggle, and persistent per-site and all-sites browser-extension
  controls.

## 2.4.0

### Minor Changes

- Add an opt-in native WebXR override that preserves browser sessions and rendering while IWER drives headset poses, controller and hand poses, hand joints, gamepads, input events, action-recording playback, anchors, and hit-test sources.

  Input sources are first published on a native animation frame and announced through `inputsourceschange`, matching the discovery path used by three.js and IWSDK. Input events use WebXR's ordering and frame semantics: `selectstart` on press, `select` and `selectend` on release, each stamped with an `XRFrame` the receiving session currently owns, with a terminating end event synthesized when a visible source disappears or playback loops, seeks, or restarts mid-action. `ActionPlayer.stepFrames()` provides deterministic manual stepping in native sessions and keeps its selected terminal frame active until explicitly stopped. Bulk pose APIs accept general iterables, including `XRHand.values()`, preserve later valid output after an untracked entry, and native gamepad facades expose immutable snapshots.

  Hit-test sources bound to an IWER-controlled space tolerate tracking jitter, keep serving their last resolved subscription while a replacement is in flight, and retry transient failures with backoff.

  Native teardown also restores host prototypes even when a browser animation-frame callback was already queued, announces the live-session transition back to browser input sources, and reports the uninstalled lifecycle state without stale capability or diagnostic state.

  Also export `GlobalSpace`, `XRReferenceSpaceType`, `ActionPlayer`, and `ActionPlayerOptions` so `XRDevice.createActionPlayer()` can be used in native mode from the package entry point.

  The native entry surface exposes `getNativeOverrideSupport` with an environment options bag and `getNativeOverride` for cross-bundle or HMR lifecycle recovery. `RuntimeOptions`, `XRGlobalObject`, `ActionPlayerEventContext`, `NativeOverrideEnvironment`, `NativeOverrideHandle`, and `NativeSessionInfo` are exported for consumers, and capability lifecycle terminology now ends at `active`.

  `installRuntime` now throws when the same XRDevice owns a native override. In native mode, `accept_session` remains application-driven and `get_session_status` reports `sessionOffered` as false.

## 2.3.0

### Minor Changes

- Add agent-ready programmatic control APIs for extension-hosted and local-tool
  automation: runtime method metadata, `connectTransport`, world/object queries,
  hand pose updates, and more reliable session status reporting.
- Expand action recording and playback with programmatic accessors, JSON export,
  seeking, frame stepping, duration/current-time reporting, looping, playback
  rate control, and optional select/squeeze event dispatch.
- Export Meta controller configs and config types, add a generic
  trigger/squeeze/thumbstick controller config, and wire haptics through the
  emulated gamepad surface.
- Add runtime lifecycle and compatibility controls including
  `XRDevice.uninstallRuntime()`, native WebXR detection/forced install,
  WebGL1 `makeXRCompatible`, and configurable user-agent override support.

### Patch Changes

- Fix session lifecycle behavior so `XRSession.end()` is idempotent and post-end
  frame/render-state behavior is closer to the WebXR spec.
- Preserve legitimate zero-valued render-state fields, including
  `inlineVerticalFieldOfView`.
- Tighten WebXR spec fidelity for transforms, depth information, hit testing,
  and event-handler getter round trips.
- Improve remote-control robustness with request timeouts, atomic transform
  validation, non-mutating dispatch params, accurate gamepad update counts, and
  complete force-release cleanup for buttons, thumbsticks, and hand pinch.
- Fix action-player edge cases for single-frame recordings, end-of-recording
  reads, and invalid gamepad data.
- Reduce per-frame allocations across spaces, frames, sessions, views, gamepads,
  action replay, and depth buffers.
- Improve package hygiene with pnpm monorepo support, clean builds, and
  `sideEffects: false` metadata.
