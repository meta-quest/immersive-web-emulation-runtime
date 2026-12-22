---
'@iwer/native': patch
---

Release tooling only: `pnpm pack` of @iwer/native now records the bundled template APK in `packager/templates.json` (the step whose absence broke 2.9.1), refuses a template from another version, and warns when it packs without one. No change for users of the package.
