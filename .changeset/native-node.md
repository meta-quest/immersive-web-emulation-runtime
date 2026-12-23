---
'@iwer/native': minor
---

`@iwer/native` now exports its preludes (`@iwer/native/preludes`) as the single source of truth for every host, and
absorbs V8 API differences in `runtime/v8compat` (no patches).

What an app can notice, on the headset too:

- A `<canvas width height>` in the document starts at its attribute size; it was 300x150 until a script set one.
- `getComputedStyle` reports `width`, `height` and the offsets of positioned elements in pixels, resolved from inline
  styles (viewport and percentage units, `calc()`), for connected elements that are not `display: none`.
- `clientWaitSync` always flushes, so polling a fence without the flush bit ends.
- `WEBGL_provoking_vertex` is never exposed: its one method had no implementation.
- An unhandled worker error is logged with one "Uncaught" instead of two.

For other hosts: `sessionStorage` survives a reload when the host provides a per-tab store, a browser-like host can set
media features (`GlueConfig.media`), and the WebGL prelude's host object (`globalThis.__iwnWebGL`) gains `fenceFrame()`,
`framesDone(maxInFlight)`, `waitForFrames(maxInFlight, timeoutMs)` and `framesInFlight()`: frame pacing without a swap
chain (a fence per frame, at most N frames in flight). The APK uses none of these. They serve the new
`@iwer/native-node` addon (the runtime modules as one Node addon for headless hosts such as the IWSDK Node runtime),
which is private for now: it is packed locally (`scripts/build-tgz.sh --with-native-node`) and not published.
