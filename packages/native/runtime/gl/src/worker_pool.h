// Copyright (c) Meta Platforms, Inc. and affiliates.
//
// This source code is licensed under the MIT license found in the
// LICENSE file in the root directory of this source tree.

// The threads ANGLE's shader compile and link tasks run on (egl_dyn.cc): started on demand, detached, never stopped.
#pragma once

#include <condition_variable>
#include <cstddef>
#include <deque>
#include <mutex>

#include "../../compat/iwn_posix.h"

namespace iwn::gl {

class WorkerPool {
 public:
  using Fn = void (*)(void*);

  WorkerPool(size_t stack_bytes, unsigned max_threads) : stack_bytes_(stack_bytes), max_(max_threads) {}

  void Post(Fn fn, void* data) {
    std::unique_lock<std::mutex> lock(mu_);
    tasks_.push_back({fn, data});
    // Queued tasks against idle threads, not "is one idle": a thread that was woken counts as idle until it runs, so
    // several tasks posted in a row would all wait for that one.
    if (tasks_.size() > idle_ && threads_ < max_ && iwn_start_thread(stack_bytes_, &WorkerPool::Run, this)) {
      ++threads_;
    } else if (threads_ == 0) {
      // No worker could start: run it here (the caller waits on it either way).
      tasks_.pop_back();
      lock.unlock();
      fn(data);
      return;
    }
    cv_.notify_one();
  }

 private:
  struct Task {
    Fn fn;
    void* data;
  };

  static void Run(void* self) {
    iwn_set_thread_name("iwn-gl-worker");
    auto* w = static_cast<WorkerPool*>(self);
    std::unique_lock<std::mutex> lock(w->mu_);
    for (;;) {
      ++w->idle_;
      w->cv_.wait(lock, [w] { return !w->tasks_.empty(); });
      --w->idle_;
      const Task task = w->tasks_.front();
      w->tasks_.pop_front();
      lock.unlock();
      task.fn(task.data);
      lock.lock();
    }
  }

  const size_t stack_bytes_;
  const unsigned max_;
  std::mutex mu_;
  std::condition_variable cv_;
  std::deque<Task> tasks_;
  size_t threads_ = 0, idle_ = 0;
};

}  // namespace iwn::gl
