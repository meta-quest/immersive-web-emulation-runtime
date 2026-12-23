/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

export * from './config/types.ts';
export * from './config/validate.ts';
export * from './config/resolve.ts';
export * from './config/load.ts';
export { FEATURE_MANIFEST, INTERNET_PERMISSION } from './config/features.ts';
export { NATIVE_TARGET_JSON_SCHEMA } from './config/schema.ts';
export { VERSION } from './version.ts';
// The compat checker and the dist walk: shared by every host's tooling (the APK host's `iwer-native` CLI and packer
// live in @iwer/native-metavr).
export * from '../compat/src/dist.ts';
export { CAMERA_SIGNAL, scanDist } from '../compat/src/scan.ts';
export {
  checkProject,
  loadBaseline,
  runCompatCommand,
  type CompatCliOptions,
} from '../compat/src/cli.ts';
export { formatCompatReport } from '../compat/src/check.ts';
export { phaseMsProblem } from '../compat/src/trace-run.ts';
