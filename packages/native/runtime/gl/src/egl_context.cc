/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

#include "egl_context.h"

#if defined(__ANDROID__)
#include <sys/stat.h>
#include <unistd.h>
#endif

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <memory>
#include <mutex>
#include <thread>
#include <unordered_map>
#include <vector>

#include "../generated/gl_api.gen.h"
#include "blob_cache.h"
#include "egl_dyn.h"
#include "log.h"
#include "stats.h"

#ifndef EGL_CONTEXT_OPENGL_ROBUST_ACCESS_EXT
#define EGL_CONTEXT_OPENGL_ROBUST_ACCESS_EXT 0x30BF
#endif
#ifndef EGL_CONTEXT_OPENGL_RESET_NOTIFICATION_STRATEGY_EXT
#define EGL_CONTEXT_OPENGL_RESET_NOTIFICATION_STRATEGY_EXT 0x3138
#endif
#ifndef EGL_LOSE_CONTEXT_ON_RESET_EXT
#define EGL_LOSE_CONTEXT_ON_RESET_EXT 0x31BF
#endif
#ifndef EGL_NO_CONFIG_KHR
#define EGL_NO_CONFIG_KHR ((EGLConfig)0)
#endif

namespace iwn::gl {

namespace {

struct ContextEntry {
  EGLContext ctx;
  bool robust;
};

std::unordered_map<uint32_t, ContextEntry>& Contexts() {
  static std::unordered_map<uint32_t, ContextEntry> map;
  return map;
}
uint32_t g_next_id = 1;
// Never destroyed at process exit (Terminate frees it): nothing may use it after the static destructors have run.
std::unique_ptr<BlobCache>& g_blob_cache = *new std::unique_ptr<BlobCache>();
// The background writer of the shader cache. Never destroyed: process.exit() runs static destructors but no Node
// cleanup hooks (so no Terminate), and destroying a finished but unjoined thread is std::terminate (the runtime child
// aborted at exit: SIGABRT, crash reports on macOS). An atexit handler joins it instead, so a write in flight completes.
//
// Writes are debounced, not dropped: a blob added within 2 s of the last write is written when those 2 s are up.
// (Dropping it lost most of a short session's blobs: an agent-time `dev up` links its programs within a second or two
// and its runtime is then stopped, so the next session compiled them all again.) A join (exit, Terminate) cuts the
// wait short and writes at once.
std::thread& FlushThread() {
  static std::thread* thread = new std::thread();
  return *thread;
}
std::mutex g_flush_mu;
std::condition_variable g_flush_cv;
bool g_flushing = false;     // a writer thread is running (under g_flush_mu)
bool g_flush_again = false;  // a blob arrived while it was writing
bool g_flush_now = false;    // a join is waiting: write without the debounce
bool g_flush_closed = false; // shutting down: no new writer (WriteShaderCacheAndTerminate)
std::chrono::steady_clock::time_point g_last_flush{};
void JoinFlushThread() {
  std::thread writer;
  {
    std::lock_guard<std::mutex> lock(g_flush_mu);
    g_flush_now = true;
    writer = std::move(FlushThread());  // taken under the lock: ANGLE threads may start a writer meanwhile
  }
  g_flush_cv.notify_all();
  if (writer.joinable()) writer.join();
  std::lock_guard<std::mutex> lock(g_flush_mu);
  g_flush_now = false;
}

// eglTerminate completes the links still pending, and each adds its blobs on this thread. No writer may start for
// them: nothing would wait for it, and it wrote through a cache that was already gone (files with random names in the
// working directory). So writers stop first, and what the last links added is written here, after eglTerminate.
void WriteShaderCacheAndTerminate(EGLDisplay display) {
  StopShaderCacheWriter();  // writes before eglTerminate too, in case the driver does not return from it
  if (display == EGL_NO_DISPLAY) return;
  eglTerminate(display);
  if (g_blob_cache) g_blob_cache->Flush();
}

// SetBeforeTerminateHook (iwn/gl.h).
std::atomic<void (*)()> g_before_terminate{nullptr};
std::atomic<bool> g_host_workers_stopped{false};
void RunBeforeTerminate() {
  if (auto hook = g_before_terminate.exchange(nullptr)) {
    hook();
    g_host_workers_stopped = true;
  }
}

bool HasExt(const char* list, const char* name) {
  if (!list) return false;
  const size_t n = strlen(name);
  for (const char* p = list; (p = strstr(p, name)) != nullptr; p += n) {
    if ((p == list || p[-1] == ' ') && (p[n] == ' ' || p[n] == '\0')) return true;
  }
  return false;
}

typedef void (*SetBlobFn)(const void*, EGLsizeiANDROID, const void*, EGLsizeiANDROID);
typedef EGLsizeiANDROID (*GetBlobFn)(const void*, EGLsizeiANDROID, void*, EGLsizeiANDROID);
typedef void (*SetBlobCacheFuncsFn)(EGLDisplay, SetBlobFn, GetBlobFn);

void BlobSet(const void* k, EGLsizeiANDROID ks, const void* v, EGLsizeiANDROID vs) {
  BlobCache::EglSet(k, long(ks), v, long(vs));
  MaybeFlushShaderCacheAsync();  // ANGLE adds a program's blobs when its link completes, on any thread
}
EGLsizeiANDROID BlobGet(const void* k, EGLsizeiANDROID ks, void* v, EGLsizeiANDROID vs) {
  return EGLsizeiANDROID(BlobCache::EglGet(k, long(ks), v, long(vs)));
}

// Without our own blob cache: say which shader cache applies, and whether the platform's file exists yet.
void LogPlatformShaderCache(bool advertised, bool settable, const std::string& cacheDir) {
#if defined(__ANDROID__)
  // Android's EGL loader writes com.android.opengl.shaders_cache into the directory ActivityThread passes it: the
  // device-protected cache directory on recent releases (/data/user_de/<user>/<package>/cache), the code cache
  // directory on older ones. Derived from the process name and uid; the first file found is reported.
  char cmdline[256] = {};
  if (FILE* f = fopen("/proc/self/cmdline", "rb")) {
    (void)!fread(cmdline, 1, sizeof(cmdline) - 1, f);
    fclose(f);
  }
  std::string pkg(cmdline);
  pkg = pkg.substr(0, pkg.find(':'));
  const std::string user = std::to_string(getuid() / 100000);
  std::vector<std::string> candidates;
  if (!pkg.empty()) {
    for (const char* sub : {"cache", "code_cache"}) {
      candidates.push_back("/data/user_de/" + user + "/" + pkg + "/" + sub + "/com.android.opengl.shaders_cache");
    }
  }
  if (!cacheDir.empty()) candidates.push_back(cacheDir + "/com.android.opengl.shaders_cache");
  for (const std::string& path : candidates) {
    struct stat st {};
    if (stat(path.c_str(), &st) == 0) {
      IWN_GL_LOG_INFO("shader cache: Android's EGL cache (%s, %lld bytes); EGL_ANDROID_blob_cache is reserved by the "
                      "platform (advertised=%d settable=%d)",
                      path.c_str(), static_cast<long long>(st.st_size), advertised ? 1 : 0, settable ? 1 : 0);
      return;
    }
  }
  IWN_GL_LOG_INFO("shader cache: Android's EGL cache (not written yet: first launch); EGL_ANDROID_blob_cache is "
                  "reserved by the platform (advertised=%d settable=%d)",
                  advertised ? 1 : 0, settable ? 1 : 0);
#else
  IWN_GL_LOG_INFO("shader cache: none (EGL_ANDROID_blob_cache advertised=%d settable=%d, dir='%s')", advertised ? 1 : 0,
                  settable ? 1 : 0, cacheDir.c_str());
#endif
}

}  // namespace

EglEnvironment& EglEnvironment::Get() {
  static EglEnvironment env;
  return env;
}

bool EglEnvironment::Init(const EglInitOptions& options) {
  if (initialized()) return true;
  if (g_host_workers_stopped) {
    SetLastInitError("WebGL is unavailable: it was shut down, and the host's worker threads with it (iwn::gl::SetBeforeTerminateHook); start a new process");
    IWN_GL_LOG_ERROR("%s", LastInitError().c_str());
    return false;
  }
#if defined(IWN_GL_BUNDLED_ANGLE)
#if defined(__linux__)
  // The bundled lavapipe keeps compiled shaders in Mesa's on-disk cache (keyed by the driver's build id, safe to share
  // between processes): next to the runtime's own blob cache unless the user chose MESA_SHADER_CACHE_DIR.
  if (!options.shaderCacheDir.empty() && !getenv("MESA_SHADER_CACHE_DIR")) {
    setenv("MESA_SHADER_CACHE_DIR", (options.shaderCacheDir + "/mesa").c_str(), 1);
  }
#endif
  {
    std::string error;
    if (!LoadEgl(&error)) {
      IWN_GL_LOG_ERROR("%s", error.c_str());
      SetLastInitError(error);
      return false;
    }
  }
  EGLint major = 0, minor = 0;
  if (!OpenAngleDisplay(&display_, &major, &minor)) {
    IWN_GL_LOG_ERROR("%s", LastInitError().c_str());
    display_ = EGL_NO_DISPLAY;
    return false;
  }
#else
  display_ = eglGetDisplay(EGL_DEFAULT_DISPLAY);
  if (display_ == EGL_NO_DISPLAY) return false;
  EGLint major = 0, minor = 0;
  if (!eglInitialize(display_, &major, &minor)) {
    char code[16];
    snprintf(code, sizeof(code), "%x", static_cast<unsigned>(eglGetError()));
    SetLastInitError(std::string("WebGL is unavailable: eglInitialize failed (EGL error 0x") + code + ")");
    IWN_GL_LOG_ERROR("%s", LastInitError().c_str());
    display_ = EGL_NO_DISPLAY;
    return false;
  }
#endif
  const char* exts = eglQueryString(display_, EGL_EXTENSIONS);
  surfaceless_ = HasExt(exts, "EGL_KHR_surfaceless_context");
  robust_available_ = HasExt(exts, "EGL_EXT_create_context_robustness");

  // GL-22: the blob cache must be installed before the first context is created on the display. On Android, the
  // platform's EGL loader keeps EGL_ANDROID_blob_cache for its own per-app shader cache: it leaves the extension out
  // of the string apps see and eglGetProcAddress("eglSetBlobCacheFuncsANDROID") returns null (measured on Quest 3,
  // Horizon OS / Android 14). That cache (ActivityThread sets it up for every app process) then persists the
  // driver's compiled shaders across launches. On hosts (ANGLE) the runtime installs its own.
  const bool blobExt = HasExt(exts, "EGL_ANDROID_blob_cache");
  auto setFuncs = reinterpret_cast<SetBlobCacheFuncsFn>(eglGetProcAddress("eglSetBlobCacheFuncsANDROID"));
  if (!options.shaderCacheDir.empty() && setFuncs) {
    // The GL backend and the bundle build are part of the key: blobs of one driver (or ANGLE build) are meaningless
    // to another, so a different bundle (IWN_ANGLE_DIR, an upgrade) starts an empty cache instead of reading them.
    const std::string key = options.shaderCacheKey + "|gl=" + Angle().backend + "|" + Angle().build;
    g_blob_cache =
        std::make_unique<BlobCache>(options.shaderCacheDir + "/iwn-gl-blobs.bin", key, options.shaderCacheMaxBytes);
    g_blob_cache->Load();
    BlobCache::SetGlobal(g_blob_cache.get());
    {
      std::lock_guard<std::mutex> lock(g_flush_mu);
      g_flush_closed = false;  // a new display after Terminate
    }
    (void)eglGetError();
    setFuncs(display_, BlobSet, BlobGet);
    if (const EGLint err = eglGetError(); err != EGL_SUCCESS) {  // e.g. funcs already set on this display
      IWN_GL_LOG_WARN("shader cache: eglSetBlobCacheFuncsANDROID failed (0x%x)", err);
      BlobCache::SetGlobal(nullptr);
      g_blob_cache.reset();
    }
  }
  if (g_blob_cache) {
    IWN_GL_LOG_INFO("shader cache: runtime blob cache %s/iwn-gl-blobs.bin (%zu entries, %llu bytes)",
                    options.shaderCacheDir.c_str(), g_blob_cache->entries(),
                    static_cast<unsigned long long>(g_blob_cache->bytes()));
  } else {
    LogPlatformShaderCache(blobExt, setFuncs != nullptr, options.shaderCacheDir);
  }

  eglBindAPI(EGL_OPENGL_ES_API);
  // A config is needed for a pbuffer (no surfaceless support) and by OpenXR's graphics binding.
  const EGLint cfgAttribs[] = {EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT_KHR,
                               EGL_SURFACE_TYPE,    EGL_PBUFFER_BIT,
                               EGL_RED_SIZE,        8,
                               EGL_GREEN_SIZE,      8,
                               EGL_BLUE_SIZE,       8,
                               EGL_ALPHA_SIZE,      8,
                               EGL_NONE};
  EGLint n = 0;
  if (!eglChooseConfig(display_, cfgAttribs, &config_, 1, &n) || n == 0) config_ = EGL_NO_CONFIG_KHR;
  if (config_ == EGL_NO_CONFIG_KHR && !HasExt(exts, "EGL_KHR_no_config_context")) {
    IWN_GL_LOG_ERROR("no ES3 EGL config");
    return false;
  }
  root_ = NewContext(EGL_NO_CONTEXT, options.robustAccess && robust_available_);
  if (root_ == EGL_NO_CONTEXT && options.robustAccess) root_ = NewContext(EGL_NO_CONTEXT, false);
  if (root_ == EGL_NO_CONTEXT) {
    IWN_GL_LOG_ERROR("cannot create the root ES 3.2 context: 0x%x", eglGetError());
    return false;
  }
  if (!surfaceless_ && config_ != EGL_NO_CONFIG_KHR) {
    const EGLint pb[] = {EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE};
    pbuffer_ = eglCreatePbufferSurface(display_, config_, pb);
  }
  IWN_GL_LOG_INFO("EGL %d.%d, surfaceless=%d robust=%d blobcache=%d", major, minor, surfaceless_ ? 1 : 0,
                  robust_available_ ? 1 : 0, g_blob_cache ? 1 : 0);
#if defined(IWN_GL_BUNDLED_ANGLE)
  // process.exit() runs the C exit handlers without the host's environment cleanup (which calls Terminate): the
  // driver's static destructors (lavapipe's LLVM) would then run under shader compiles still in flight on ANGLE's
  // worker threads and fault. Registered after the driver loaded, this handler runs before those destructors:
  // eglTerminate (which also destroys the contexts) waits for the GL's work and threads, and the shader cache is
  // flushed. It touches no function-local statics that may already be destroyed. A no-op after Terminate.
  {
    static bool registered = false;
    if (!registered) {
      registered = true;
      std::atexit([] { EglEnvironment::Get().QuiesceForExit(); });
    }
  }
#endif
  return Bind(root_);
}

EGLContext EglEnvironment::NewContext(EGLContext share, bool robust) {
#if defined(IWN_GL_BUNDLED_ANGLE)
  // Hosts: robust buffer access on every context. WebGL requires out-of-range index and vertex fetches to be safe,
  // and the binding leaves that check to the driver. (Not ANGLE's WebGL-compatibility contexts: with this ANGLE they
  // drop the ES 3.0 ETC2/EAC formats and ETC1, break the binding's webgl_DrawID multi-draw, and still accept the
  // invalid shaders the binding lets through; measured on the WebGL conformance subset.)
  if (robust_available_) robust = true;
#endif
  std::vector<EGLint> attribs = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 2};
  if (robust) {
    attribs.insert(attribs.end(), {EGL_CONTEXT_OPENGL_ROBUST_ACCESS_EXT, EGL_TRUE,
                                   EGL_CONTEXT_OPENGL_RESET_NOTIFICATION_STRATEGY_EXT, EGL_LOSE_CONTEXT_ON_RESET_EXT});
  }
  attribs.push_back(EGL_NONE);
  EGLContext ctx = eglCreateContext(display_, config_, share, attribs.data());
  if (ctx == EGL_NO_CONTEXT) {
    // ES 3.1/3.0 drivers: WebGL 2 needs ES 3.0.
    attribs[3] = 0;
    ctx = eglCreateContext(display_, config_, share, attribs.data());
  }
  return ctx;
}

bool EglEnvironment::Bind(EGLContext ctx) {
  Stats().contextSwitches++;
  EGLSurface s = surfaceless_ ? EGL_NO_SURFACE : pbuffer_;
  return eglMakeCurrent(display_, s, s, ctx) == EGL_TRUE;
}

bool EglEnvironment::MakeRootCurrent() {
  if (!initialized()) return false;
  current_ = 0;
  return Bind(root_);
}

uint32_t EglEnvironment::CreateContext(const WebGLContextOptions& options) {
  if (!initialized() && !Init(EglInitOptions{})) return 0;
  const bool robust = options.robustAccess && robust_available_;
  EGLContext ctx = NewContext(root_, robust);
  if (ctx == EGL_NO_CONTEXT) return 0;
  const uint32_t id = g_next_id++;
  Contexts()[id] = {ctx, robust};
  return id;
}

bool EglEnvironment::MakeCurrent(uint32_t id) {
  if (id == current_) return true;
  auto it = Contexts().find(id);
  if (it == Contexts().end()) return false;
  if (!Bind(it->second.ctx)) return false;
  current_ = id;
  return true;
}

void EglEnvironment::DestroyContext(uint32_t id) {
  auto it = Contexts().find(id);
  if (it == Contexts().end()) return;
  if (current_ == id) MakeRootCurrent();
  eglDestroyContext(display_, it->second.ctx);
  Contexts().erase(it);
}

std::vector<uint32_t> EglEnvironment::ContextIds() const {
  std::vector<uint32_t> ids;
  ids.reserve(Contexts().size());
  for (const auto& [id, e] : Contexts()) ids.push_back(id);
  return ids;
}

EGLContext EglEnvironment::Handle(uint32_t id) const {
  auto it = Contexts().find(id);
  return it == Contexts().end() ? EGL_NO_CONTEXT : it->second.ctx;
}

uint32_t EglEnvironment::ResetStatus(uint32_t id) {
  auto it = Contexts().find(id);
  if (it == Contexts().end() || !it->second.robust || !Api().GetGraphicsResetStatusEXT) return GL_NO_ERROR;
  if (!MakeCurrent(id)) return GL_NO_ERROR;
  return Api().GetGraphicsResetStatusEXT();
}

void SetBeforeTerminateHook(void (*hook)()) { g_before_terminate.store(hook); }

void EglEnvironment::QuiesceForExit() {
  RunBeforeTerminate();  // the host's workers first: no link completes on another thread from here on
  if (display_ != EGL_NO_DISPLAY) eglMakeCurrent(display_, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  WriteShaderCacheAndTerminate(display_);
  display_ = EGL_NO_DISPLAY;
}

void EglEnvironment::Terminate() {
  RunBeforeTerminate();
  for (auto& [id, e] : Contexts()) eglDestroyContext(display_, e.ctx);
  Contexts().clear();
  if (display_ != EGL_NO_DISPLAY) {
    eglMakeCurrent(display_, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
    if (pbuffer_ != EGL_NO_SURFACE) eglDestroySurface(display_, pbuffer_);
    if (root_ != EGL_NO_CONTEXT) eglDestroyContext(display_, root_);
  }
  WriteShaderCacheAndTerminate(display_);
  BlobCache::SetGlobal(nullptr);
  g_blob_cache.reset();
  display_ = EGL_NO_DISPLAY;
  root_ = EGL_NO_CONTEXT;
  pbuffer_ = EGL_NO_SURFACE;
  current_ = 0;
}

bool FlushShaderCache() {
  JoinFlushThread();
  return g_blob_cache ? g_blob_cache->Flush() : true;
}

void StopShaderCacheWriter() {
  {
    std::lock_guard<std::mutex> lock(g_flush_mu);
    g_flush_closed = true;
  }
  FlushShaderCache();
}

void MaybeFlushShaderCacheAsync() {
  BlobCache* cache = g_blob_cache.get();
  if (!cache || !cache->dirty()) return;
  std::unique_lock<std::mutex> lock(g_flush_mu);
  if (g_flush_closed) return;
  if (g_flushing) {
    g_flush_again = true;  // the running writer goes round once more
    return;
  }
  if (FlushThread().joinable()) FlushThread().join();  // finished: it cleared g_flushing before returning
  static const bool joinAtExit = std::atexit(&JoinFlushThread) == 0;
  (void)joinAtExit;
  g_flushing = true;
  FlushThread() = std::thread([cache] {
    std::unique_lock<std::mutex> lock(g_flush_mu);
    for (;;) {
      g_flush_cv.wait_until(lock, g_last_flush + std::chrono::seconds(2), [] { return g_flush_now; });
      g_flush_again = false;
      lock.unlock();
      cache->Flush();
      lock.lock();
      g_last_flush = std::chrono::steady_clock::now();
      if (!g_flush_again) break;
    }
    g_flushing = false;
  });
}
const BlobCache* ShaderCache() { return g_blob_cache.get(); }

}  // namespace iwn::gl
