/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// iwn_native.node: the @iwer/native runtime modules for Node. Context-aware, so every worker_thread loads its own
// instance. The JS surface (src/index.ts wraps it):
//
//   configure({ storageDir?, canvas2dAssetRoot?, glShaderCacheDir? })
//       canvas2dAssetRoot: the directory holding fonts/ (runtime/canvas2d), as the APK's assets hold iwn/fonts/.
//       Process-wide settings; call once, before the first install(). Later calls throw.
//   install(global, modules) -> natives
//       Registers the named modules into the realm (node:vm context) that owns `global`, exactly as the APK's core
//       registers them at context creation: the natives object, and every function and object the modules create,
//       belong to that realm. Registering a module again in the same isolate retires the previous realm's state
//       (the modules' reload semantics, PROC-8). gl and audio are page-only (one GL thread, Web Audio on the main
//       thread), as in the APK.
//   stats() -> { tasksRun, tasksQueued, loopRefs }  this thread's loop host
//   performMicrotaskCheckpoint()
//       Runs the isolate's microtask queue now (HTML "perform a microtask checkpoint"): the host calls it after each
//       animation-frame callback, which Node's event loop would otherwise only do after the whole frame.
//   version, nodeAbi, v8Version, modules
#include <node.h>
#include <v8.h>

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <timeapi.h>
#pragma comment(lib, "winmm.lib")
#endif

#include <cstring>
#include <mutex>
#include <set>
#include <string>
#include <vector>

#include "api.h"
#include "canvas2d_v8.h"
#include "iwn/audio.h"
#include "iwn/gl.h"
#include "iwn/image/pool.h"
#include "iwn/image/v8_binding.h"
#include "iwn/storage/module.h"
#include "loop_host.h"

void iwn_register_audio(v8::Isolate*, v8::Local<v8::Context>, v8::Local<v8::Object>);

namespace {

using RegisterFn = void (*)(v8::Isolate*, v8::Local<v8::Context>, v8::Local<v8::Object>);

struct Module {
  const char* name;
  RegisterFn reg;
  bool page_only;
};

// Registration order follows runtime/CMakeLists.txt: image before gl and canvas2d (their image-handle paths).
const Module kModules[] = {
    {"image", &iwn_register_image, false},
    {"gl", &iwn_register_gl, true},
    {"canvas2d", &iwn_register_canvas2d, false},
    {"audio", &iwn_register_audio, true},
    {"storage", &iwn_register_storage, false},
};

std::mutex g_config_mu;
std::set<v8::Isolate*> g_cleanup_registered;  // guarded by g_config_mu
bool g_configured = false;  // guarded by g_config_mu
bool g_main_claimed = false;  // guarded by g_config_mu: the isolate that may install page-only modules
v8::Isolate* g_main_isolate = nullptr;  // guarded by g_config_mu

// Node environment teardown for an isolate that installed modules (process exit, or a worker_thread ending): what
// the APK core's shutdown hooks do before Isolate::Dispose. V8 runs no weak callbacks at teardown, so the modules'
// per-isolate state (V8 handles, native handles still referenced from JS) is released here, while the isolate is
// still valid. Registered after the loop host's hook, so it runs before it (Node runs cleanup hooks in reverse).
void DisposeIsolate(void* arg) {
  auto* isolate = static_cast<v8::Isolate*>(arg);
  bool main;
  {
    std::lock_guard<std::mutex> lock(g_config_mu);
    g_cleanup_registered.erase(isolate);
    main = g_main_isolate == isolate;
  }
  iwn_storage_flush_all();  // localStorage is durable before the realm goes away (PROC-7)
  iwn_storage_dispose_isolate(isolate);
  iwn::canvas2d::DisposeIsolate(isolate);
  iwn::image::DisposeIsolate(isolate);
  if (main) {
    iwn::audio::shutdown();  // stops the output device and joins every audio thread
    iwn::gl::Shutdown();
  }
}

void Throw(v8::Isolate* isolate, const char* message) {
  isolate->ThrowException(v8::Exception::TypeError(v8::String::NewFromUtf8(isolate, message).ToLocalChecked()));
}

bool OptionalString(v8::Isolate* isolate, v8::Local<v8::Context> ctx, v8::Local<v8::Object> options, const char* key,
                    std::string* out) {
  v8::Local<v8::Value> value;
  if (!options->Get(ctx, v8::String::NewFromUtf8(isolate, key).ToLocalChecked()).ToLocal(&value)) return false;
  if (value->IsUndefined() || value->IsNull()) return true;
  if (!value->IsString()) {
    Throw(isolate, (std::string("configure: ") + key + " must be a string").c_str());
    return false;
  }
  v8::String::Utf8Value utf8(isolate, value);
  *out = std::string(*utf8, static_cast<size_t>(utf8.length()));
  return true;
}

void Configure(const v8::FunctionCallbackInfo<v8::Value>& info) {
  v8::Isolate* isolate = info.GetIsolate();
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  if (info.Length() < 1 || !info[0]->IsObject()) return Throw(isolate, "configure: expected an options object");
  v8::Local<v8::Object> options = info[0].As<v8::Object>();
  std::string storage_dir, font_dir, shader_dir, angle_dir;
  if (!OptionalString(isolate, ctx, options, "storageDir", &storage_dir) ||
      !OptionalString(isolate, ctx, options, "canvas2dAssetRoot", &font_dir) ||
      !OptionalString(isolate, ctx, options, "glShaderCacheDir", &shader_dir) ||
      !OptionalString(isolate, ctx, options, "glAngleDir", &angle_dir)) {
    return;
  }
  std::lock_guard<std::mutex> lock(g_config_mu);
  if (g_configured) return Throw(isolate, "configure: already configured for this process");
  g_configured = true;
  if (!storage_dir.empty()) {
    IwnStorageOptions storage;
    storage.data_dir = storage_dir;
    iwn_storage_configure(storage);
  }
  if (!font_dir.empty()) iwn::canvas2d::api::SetAssetRoot(font_dir);
  iwn::gl::InitOptions gl;
  gl.shaderCacheDir = shader_dir;
  gl.angleDir = angle_dir;
  gl.shaderCacheKey = std::string("iwer-native-node|") + IWN_NATIVE_NODE_VERSION;
  // At exit (process.exit runs the C exit handlers, not Node's cleanup), the image decode workers stop before the GL
  // is torn down: a decode completing then reached state already destroyed (SIGABRT at exit, macOS).
  iwn::gl::SetBeforeTerminateHook(&iwn::image::TaskPool::QuiesceShared);
  // WebGL renders through the bundled ANGLE: a host that cannot initialise it cannot run apps, so say why.
  if (!iwn::gl::Init(gl)) {
    const std::string& why = iwn::gl::LastInitError();
    return Throw(isolate, why.empty() ? "WebGL is unavailable: GL initialisation failed" : why.c_str());
  }
  info.GetReturnValue().Set(v8::Boolean::New(isolate, true));
}

void Install(const v8::FunctionCallbackInfo<v8::Value>& info) {
  v8::Isolate* isolate = info.GetIsolate();
  v8::Local<v8::Context> current = isolate->GetCurrentContext();
  if (info.Length() < 2 || !info[0]->IsObject() || !info[1]->IsArray()) {
    return Throw(isolate, "install: expected (global, moduleNames[])");
  }
  v8::Local<v8::Context> target;
  if (!info[0].As<v8::Object>()->GetCreationContext(isolate).ToLocal(&target)) {
    return Throw(isolate, "install: the target global has no creation context");
  }
  v8::Local<v8::Array> names = info[1].As<v8::Array>();
  std::vector<const Module*> selected;
  for (uint32_t i = 0; i < names->Length(); ++i) {
    v8::Local<v8::Value> name;
    if (!names->Get(current, i).ToLocal(&name)) return;
    v8::String::Utf8Value utf8(isolate, name);
    const Module* found = nullptr;
    for (const Module& m : kModules) {
      if (*utf8 && std::strcmp(*utf8, m.name) == 0) found = &m;
    }
    if (!found) return Throw(isolate, (std::string("install: unknown module ") + (*utf8 ? *utf8 : "?")).c_str());
    selected.push_back(found);
  }
  {
    std::lock_guard<std::mutex> lock(g_config_mu);
    for (const Module* m : selected) {
      if (!m->page_only) continue;
      if (!g_main_claimed) {
        g_main_claimed = true;
        g_main_isolate = isolate;
      } else if (g_main_isolate != isolate) {
        return Throw(isolate, (std::string("install: ") + m->name + " is page-only (main thread)").c_str());
      }
    }
  }
  iwn::native_node::EnsureLoopHost(isolate);
  bool add_cleanup;
  {
    std::lock_guard<std::mutex> lock(g_config_mu);
    add_cleanup = g_cleanup_registered.insert(isolate).second;
  }
  if (add_cleanup) node::AddEnvironmentCleanupHook(isolate, &DisposeIsolate, isolate);
  v8::Context::Scope scope(target);
  v8::Local<v8::Object> natives = v8::Object::New(isolate);
  for (const Module* m : selected) {
    if (std::strcmp(m->name, "audio") == 0) {
      iwn::audio::HostHooks hooks;
      hooks.postToMain = &iwn::native_node::PostToMainLoop;
      iwn::audio::setHostHooks(hooks);
    }
    m->reg(isolate, target, natives);
  }
  info.GetReturnValue().Set(natives);
}

void Stats(const v8::FunctionCallbackInfo<v8::Value>& info) {
  v8::Isolate* isolate = info.GetIsolate();
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  iwn::native_node::LoopHostStats s = iwn::native_node::StatsFor(isolate);
  v8::Local<v8::Object> out = v8::Object::New(isolate);
  auto set = [&](const char* key, double value) {
    out->Set(ctx, v8::String::NewFromUtf8(isolate, key).ToLocalChecked(), v8::Number::New(isolate, value)).Check();
  };
  set("tasksRun", static_cast<double>(s.tasksRun));
  set("tasksQueued", static_cast<double>(s.tasksQueued));
  set("loopRefs", static_cast<double>(s.refs));
  info.GetReturnValue().Set(out);
}

void PerformMicrotaskCheckpoint(const v8::FunctionCallbackInfo<v8::Value>& info) {
  info.GetIsolate()->PerformMicrotaskCheckpoint();
}

}  // namespace

NODE_MODULE_INIT(/* exports, module, context */) {
#if defined(_WIN32)
  // Windows' default timer resolution is 15.6 ms: libuv timers (the host's 60 Hz frame phase, setTimeout) would land
  // on 15.6 ms ticks, so frames came at 31 or 47 ms. 1 ms for this process, as Chromium raises it while animating.
  {
    static bool raised = timeBeginPeriod(1) == TIMERR_NOERROR;
    (void)raised;
  }
#endif
  v8::Isolate* isolate = context->GetIsolate();
  auto str = [&](const char* s) { return v8::String::NewFromUtf8(isolate, s).ToLocalChecked(); };
  auto fn = [&](const char* name, v8::FunctionCallback cb) {
    exports->Set(context, str(name), v8::FunctionTemplate::New(isolate, cb)->GetFunction(context).ToLocalChecked())
        .Check();
  };
  fn("configure", Configure);
  fn("install", Install);
  fn("flushStorage", [](const v8::FunctionCallbackInfo<v8::Value>&) { iwn_storage_flush_all(); });
  fn("stopShaderCacheWriter", [](const v8::FunctionCallbackInfo<v8::Value>&) { iwn::gl::StopShaderCacheWriter(); });
  fn("stats", Stats);
  fn("performMicrotaskCheckpoint", PerformMicrotaskCheckpoint);
  exports->Set(context, str("version"), str(IWN_NATIVE_NODE_VERSION)).Check();
  exports->Set(context, str("nodeAbi"), v8::Integer::New(isolate, NODE_MODULE_VERSION)).Check();
  exports->Set(context, str("v8Version"), str(v8::V8::GetVersion())).Check();
  v8::Local<v8::Array> modules = v8::Array::New(isolate);
  uint32_t i = 0;
  for (const Module& m : kModules) modules->Set(context, i++, str(m.name)).Check();
  exports->Set(context, str("modules"), modules).Check();
}
