/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The event-loop contract the runtime modules expect from their embedder (runtime/net/include/iwn/loop_hooks.h),
// implemented over the libuv loop of the Node thread that owns an isolate: the main thread and every worker_thread
// get their own LoopHost. Background threads (image decode pool, storage I/O, the audio notifier) post completions;
// they run as tasks on that thread's loop, followed by a microtask checkpoint, as a browser task would.
#ifndef IWN_NATIVE_NODE_LOOP_HOST_H_
#define IWN_NATIVE_NODE_LOOP_HOST_H_

#include <v8-isolate.h>

namespace iwn::native_node {

// Binds the isolate's loop hooks (idempotent per isolate) and arranges the unbind at Node environment teardown.
void EnsureLoopHost(v8::Isolate* isolate);

// Queues fn(arg) on the main isolate's loop from any thread; false when the main loop is gone. The audio module's
// HostHooks::postToMain (Web Audio is main-thread only).
bool PostToMainLoop(void* user, void (*fn)(void*), void* arg);

// Tasks posted to a loop that are still waiting, plus keep-alive references held by pending work (for stats()).
struct LoopHostStats {
  unsigned long long tasksRun;
  unsigned long long tasksQueued;
  long refs;
};
LoopHostStats StatsFor(v8::Isolate* isolate);

}  // namespace iwn::native_node

#endif  // IWN_NATIVE_NODE_LOOP_HOST_H_
