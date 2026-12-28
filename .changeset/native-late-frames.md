---
'@iwer/native-metavr': patch
---

Native Quest apps: the runtime now raises the CPU level when the app's frames are steadily late. Before, it did so only
when a display period was missed, so an app with too much JavaScript per frame stayed at the start level. Apps that keep
up stay at that level.
