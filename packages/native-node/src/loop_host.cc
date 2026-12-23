/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

#include "loop_host.h"

#include <node.h>
#include <uv.h>

#include <deque>
#include <map>
#include <mutex>
#include <utility>

#include "iwn/loop_hooks.h"
#include "iwn/loop_hooks_registry.h"

namespace iwn::native_node {
namespace {

struct LoopHost {
  v8::Isolate* isolate = nullptr;
  uv_async_t async{};
  IwnLoopHooks hooks{};
  std::mutex mu;
  std::deque<std::pair<IwnTaskFn, void*>> queue;  // guarded by mu
  bool closing = false;                           // guarded by mu
  long refs = 0;                                  // JS thread only
  unsigned long long run = 0;                     // JS thread only
};

std::mutex g_hosts_mu;
std::map<v8::Isolate*, LoopHost*> g_hosts;  // guarded by g_hosts_mu
LoopHost* g_main = nullptr;                 // guarded by g_hosts_mu: the first isolate that loaded the addon

int Post(void* user, IwnTaskFn fn, void* arg) {
  auto* host = static_cast<LoopHost*>(user);
  {
    std::lock_guard<std::mutex> lock(host->mu);
    if (host->closing) return 0;
    host->queue.emplace_back(fn, arg);
  }
  uv_async_send(&host->async);
  return 1;
}

void Ref(void* user) {
  auto* host = static_cast<LoopHost*>(user);
  if (host->refs++ == 0) uv_ref(reinterpret_cast<uv_handle_t*>(&host->async));
}

void Unref(void* user) {
  auto* host = static_cast<LoopHost*>(user);
  if (host->refs > 0 && --host->refs == 0) uv_unref(reinterpret_cast<uv_handle_t*>(&host->async));
}

void Drain(uv_async_t* handle) {
  auto* host = static_cast<LoopHost*>(handle->data);
  std::deque<std::pair<IwnTaskFn, void*>> tasks;
  {
    std::lock_guard<std::mutex> lock(host->mu);
    tasks.swap(host->queue);
  }
  if (tasks.empty()) return;
  v8::Isolate* isolate = host->isolate;
  v8::HandleScope scope(isolate);
  for (auto& [fn, arg] : tasks) {
    fn(arg);
    ++host->run;
    // Each completion is its own task: promise reactions it queued run before the next one, as in a browser.
    isolate->PerformMicrotaskCheckpoint();
  }
}

// Node environment teardown (process exit, or a worker_thread ending): unbind first, so the modules see no hooks and
// drop late completions themselves (the loop_hooks.h contract), then close the handle on this loop.
void Teardown(void* arg) {
  auto* host = static_cast<LoopHost*>(arg);
  iwn::UnbindLoopHooks(host->isolate);
  std::deque<std::pair<IwnTaskFn, void*>> dropped;
  {
    std::lock_guard<std::mutex> lock(host->mu);
    host->closing = true;
    dropped.swap(host->queue);
  }
  {
    std::lock_guard<std::mutex> lock(g_hosts_mu);
    g_hosts.erase(host->isolate);
    if (g_main == host) g_main = nullptr;
  }
  // Completions queued but not yet run are not run: the isolate is going away. Their arguments are the posting
  // module's allocations, released with the process (a worker exiting with I/O in flight leaks those few objects).
  uv_close(reinterpret_cast<uv_handle_t*>(&host->async), [](uv_handle_t* handle) {
    delete static_cast<LoopHost*>(handle->data);
  });
}

}  // namespace

void EnsureLoopHost(v8::Isolate* isolate) {
  {
    std::lock_guard<std::mutex> lock(g_hosts_mu);
    if (g_hosts.count(isolate)) return;
  }
  auto* host = new LoopHost();
  host->isolate = isolate;
  host->hooks = IwnLoopHooks{host, &Post, &Ref, &Unref};
  uv_async_init(node::GetCurrentEventLoop(isolate), &host->async, &Drain);
  host->async.data = host;
  // Idle unless pending work holds a reference (IwnLoopHooks::ref), so an idle addon never keeps Node alive.
  uv_unref(reinterpret_cast<uv_handle_t*>(&host->async));
  {
    std::lock_guard<std::mutex> lock(g_hosts_mu);
    g_hosts[isolate] = host;
    if (!g_main) g_main = host;
  }
  iwn::BindLoopHooks(isolate, &host->hooks);
  node::AddEnvironmentCleanupHook(isolate, &Teardown, host);
}

bool PostToMainLoop(void*, void (*fn)(void*), void* arg) {
  // Held across Post: Teardown removes the host from the map before its handle closes, so a host found here is
  // still open (or refuses the task with closing set).
  std::lock_guard<std::mutex> lock(g_hosts_mu);
  return g_main && Post(g_main, fn, arg) != 0;
}

LoopHostStats StatsFor(v8::Isolate* isolate) {
  std::lock_guard<std::mutex> lock(g_hosts_mu);
  auto it = g_hosts.find(isolate);
  if (it == g_hosts.end()) return {0, 0, 0};
  LoopHost* host = it->second;
  std::lock_guard<std::mutex> queue_lock(host->mu);
  return {host->run, static_cast<unsigned long long>(host->queue.size()), host->refs};
}

}  // namespace iwn::native_node
