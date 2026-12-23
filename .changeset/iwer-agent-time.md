---
'iwer': minor
'@iwer/extension-bridge': minor
---

Remote control for hosts that own time (IWSDK's agent-controlled time).

- `XRDeviceOptions.releaseTimeoutMs`: how long `device.remote` stays captured once nothing is queued before control goes back to manual (default 30000, at most 2147483647). `null` never releases on a timer; the device stays captured until `forceRelease()`. `RELEASE_TIMEOUT_MS` reports the timeout (`Infinity` when disabled) and `releaseTimeoutMs` the setting.
- Target names as positions: `position` in `set_transform` and `animate_to`, and `target` in `look_at`, take a target name the page's target resolver knows (`remote.setTargetResolver`, the one `run_sequence` uses) instead of `{x, y, z}`, placed at the centre of the target's box. `animate_to` looks the name up every frame, so the device follows a moving target. An unknown name fails when the command is sent and lists the closest names; the message now points at `list_targets` (`iwsdk xr list-targets`), for `run_sequence` too. The resolver's context (`TargetResolveContext`) can name any device.
- `animate_to.rotate: {axis: 'x'|'y'|'z'|[x, y, z], degrees}` turns relative to the orientation at the start, about an axis in the device's own frame. The angle is interpolated, so 270° turns 270° and 360° makes a full turn back to the start. Right-handed (positive is counter-clockwise looking from the axis tip); combines with `position`, not with `orientation`.
- `animate_to.moves: [{device, position?, orientation?, rotate?, anchor?, buttons?}, …]` moves several devices in one queued action, in lock-step; each device once, and not with `device`. It resolves with `{moves: [{device, position, orientation}], actualDuration}`.
- `animate_to.buttons: [{index, value, touched?}]` (controllers; per move with `moves`) writes `set_gamepad_state` buttons in the frame the motion ends, e.g. releasing squeeze at the end of a throw.
- Device id `head` is an alias of `headset`.
- The method catalog (`iwer/lib/remote/catalog.js`) describes the new parameters (`animate_to` no longer requires `device`; pose devices list `head`), and `@iwer/extension-bridge`'s `xr_animate_to`, `xr_set_transform` and `xr_look_at` take them.

An exception thrown by an XR animation frame callback is reported as WebXR says ("report the exception"): through `reportError()` where the host has it, so the window `error` event fires and error tracking sees it, instead of only `console.error`. The other callbacks of the frame still run. Without `reportError()` it still goes to `console.error`.
