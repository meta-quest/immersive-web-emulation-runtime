---
'iwer': minor
---

Add asymmetric per-eye frustum projection support (`computeAsymmetricProjectionMatrix` with WebGL `[-1, 1]` and WebGPU `[0, 1]` clip depth), multiview/MSAA emulation (`supportsMultiview`, `supportsMultiviewMSAA`, `getMultiviewSubImage`), and `XRGPUFrameInspector` for per-eye GPU readback, stereo parity checks, and side-by-side preview blitting.
