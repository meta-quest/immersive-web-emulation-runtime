/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// @iwer/native-metavr: the headset host of @iwer/native (template APK, packer/signer, install/launch, the
// `iwer-native` CLI). The shared core (preludes, runtime sources, config schema, compat checker) is @iwer/native.
export { runCli, EXIT, type CliIo } from './cli/main.ts';
export { runDoctor, type DoctorCheck } from './cli/doctor.ts';
export { VERSION } from './version.ts';
