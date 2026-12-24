/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Included before every Linux source (CMakeLists.txt): the addon loads on glibc 2.34 and libstdc++ 3.4.29 (RHEL 9) also
// when it is built on a newer system. These two functions got a new symbol version there; this names the older one, which
// every later system still has. scripts/check-prebuilds.mjs refuses an addon that needs more.
#pragma once
#if defined(__linux__) && defined(__x86_64__)
__asm__(".symver hypot,hypot@GLIBC_2.2.5");
__asm__(".symver _ZNSt18condition_variable4waitERSt11unique_lockISt5mutexE,"
        "_ZNSt18condition_variable4waitERSt11unique_lockISt5mutexE@GLIBCXX_3.4.11");
#endif
