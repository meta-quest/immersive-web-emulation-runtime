/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

#include "egl_dyn.h"

#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

#if defined(IWN_GL_BUNDLED_ANGLE)
#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <dlfcn.h>
#endif
#include <sys/stat.h>
#endif

#include "log.h"

#if defined(IWN_GL_BUNDLED_ANGLE)
#include <algorithm>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <thread>

#include "../../compat/iwn_posix.h"
#include "worker_pool.h"
// ANGLE's platform methods (the bundle's include/platform): where it runs its worker tasks.
#if __has_include(<platform/PlatformMethods.h>)
#include <platform/PlatformMethods.h>
#define IWN_GL_ANGLE_WORKERS 1
#endif
#endif

#ifndef EGL_PLATFORM_ANGLE_ANGLE
#define EGL_PLATFORM_ANGLE_ANGLE 0x3202
#endif
#ifndef EGL_PLATFORM_ANGLE_TYPE_ANGLE
#define EGL_PLATFORM_ANGLE_TYPE_ANGLE 0x3203
#endif
#ifndef EGL_PLATFORM_ANGLE_TYPE_VULKAN_ANGLE
#define EGL_PLATFORM_ANGLE_TYPE_VULKAN_ANGLE 0x3450
#endif
#ifndef EGL_PLATFORM_ANGLE_TYPE_D3D11_ANGLE
#define EGL_PLATFORM_ANGLE_TYPE_D3D11_ANGLE 0x3208
#endif
#ifndef EGL_PLATFORM_ANGLE_NATIVE_PLATFORM_TYPE_ANGLE
#define EGL_PLATFORM_ANGLE_NATIVE_PLATFORM_TYPE_ANGLE 0x348F
#endif
#ifndef EGL_PLATFORM_SURFACELESS_MESA
#define EGL_PLATFORM_SURFACELESS_MESA 0x31DD
#endif
#ifndef EGL_PLATFORM_ANGLE_TYPE_METAL_ANGLE
#define EGL_PLATFORM_ANGLE_TYPE_METAL_ANGLE 0x3489
#endif
#ifndef EGL_PLATFORM_ANGLE_DEVICE_TYPE_ANGLE
#define EGL_PLATFORM_ANGLE_DEVICE_TYPE_ANGLE 0x3209
#endif
#ifndef EGL_PLATFORM_ANGLE_DEVICE_TYPE_HARDWARE_ANGLE
#define EGL_PLATFORM_ANGLE_DEVICE_TYPE_HARDWARE_ANGLE 0x322A
#endif
#ifndef EGL_PLATFORM_ANGLE_DEVICE_TYPE_D3D_WARP_ANGLE
#define EGL_PLATFORM_ANGLE_DEVICE_TYPE_D3D_WARP_ANGLE 0x320B
#endif

namespace iwn::gl {

namespace {

std::string g_last_init_error;

#if defined(IWN_GL_BUNDLED_ANGLE)
#if defined(_WIN32)
// Every file the Windows bundle must hold (ANGLE on D3D11; d3dcompiler_47.dll ships with Windows 10 and later).
const char* const kBundleFiles[] = {"libEGL_angle.dll", "libGLESv2_angle.dll"};
const char* const kEglLibrary = "libEGL_angle.dll";
const char* const kGlesLibrary = "libGLESv2_angle.dll";
const char* const kAnglePackage = "@iwer/angle-win32-x64";
const char kSep = '\\';
#elif defined(__APPLE__)
// Every file the macOS bundle must hold (ANGLE on Metal; libEGL opens libGLESv2 from its own directory).
const char* const kBundleFiles[] = {"libEGL_angle.dylib", "libGLESv2_angle.dylib"};
const char* const kEglLibrary = "libEGL_angle.dylib";
const char* const kGlesLibrary = "libGLESv2_angle.dylib";
const char* const kAnglePackage = "@iwer/angle-darwin-arm64";
const char kSep = '/';
#else
// Every file the Linux bundle must hold (packages/angle/build.sh writes them).
const char* const kBundleFiles[] = {"libEGL_angle.so", "libGLESv2_angle.so", "libvulkan.so.1", "libvulkan_lvp.so",
                                    "lvp_icd.json"};
const char* const kEglLibrary = "libEGL_angle.so";
const char* const kGlesLibrary = "libGLESv2_angle.so";
const char* const kAnglePackage = "@iwer/angle-linux-x64";
const char kSep = '/';
#endif

bool Exists(const std::string& p) {
  iwn_stat_t st{};
  return iwn_stat(p.c_str(), &st) == 0;
}

// An ELF file whose section header table lies inside it (a truncated copy fails); other files pass.
bool ElfLooksComplete(const std::string& path, std::string* why) {
  FILE* f = iwn_fopen(path.c_str(), "rb");
  if (!f) return true;
  unsigned char h[64] = {};
  const size_t n = fread(h, 1, sizeof(h), f);
  long long size = 0;
  if (fseek(f, 0, SEEK_END) == 0) size = ftell(f);
  fclose(f);
  if (n < 64 || h[0] != 0x7f || h[1] != 'E' || h[2] != 'L' || h[3] != 'F' || h[4] != 2) return true;  // not ELF64
  auto u = [&](int at, int bytes) {
    unsigned long long v = 0;
    for (int i = bytes - 1; i >= 0; --i) v = (v << 8) | h[at + i];  // little-endian
    return v;
  };
  const unsigned long long end = u(0x28, 8) + u(0x3c, 2) * u(0x3a, 2);  // e_shoff + e_shnum * e_shentsize
  if (end > static_cast<unsigned long long>(size)) {
    *why = "truncated: " + std::to_string(size) + " bytes, its section table ends at " + std::to_string(end);
    return false;
  }
  return true;
}

std::string& ConfiguredDir() {
  static std::string dir;
  return dir;
}

std::vector<std::string> CandidateDirs() {
  if (std::string env = iwn_getenv("IWN_ANGLE_DIR"); !env.empty()) return {env};
  if (!ConfiguredDir().empty()) return {ConfiguredDir()};
  return {};
}

void* OpenLibrary(const std::string& path, bool global, std::string* error, bool lazy = false) {
#if defined(_WIN32)
  (void)global;
  (void)lazy;
  // LOAD_WITH_ALTERED_SEARCH_PATH: the library's own directory is searched for its dependencies.
  HMODULE h = LoadLibraryExW(iwn_wide(path.c_str()).c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
  if (!h) *error = "cannot load " + path + " (Windows error " + std::to_string(GetLastError()) + ")";
  return reinterpret_cast<void*>(h);
#else
  void* h = dlopen(path.c_str(), (lazy ? RTLD_LAZY : RTLD_NOW) | (global ? RTLD_GLOBAL : RTLD_LOCAL));
  if (!h) *error = std::string("cannot load ") + dlerror();
  return h;
#endif
}

void* Symbol(void* lib, const char* name) {
#if defined(_WIN32)
  return reinterpret_cast<void*>(GetProcAddress(reinterpret_cast<HMODULE>(lib), name));
#else
  return dlsym(lib, name);
#endif
}

#if defined(_WIN32) || defined(__APPLE__)
// IWN_GL_SOFTWARE=1: use the platform's CPU rasterizer even when a GPU is present (Windows: WARP; macOS has none and
// says so; Linux renders on the CPU anyway). Diagnosis and tests of the GPU-less path.
bool ForceSoftware() {
  const char* env = getenv("IWN_GL_SOFTWARE");
  return env && *env && std::string(env) != "0";
}
#endif
#endif

#if defined(IWN_GL_ANGLE_WORKERS)
// ANGLE compiles and links shaders on worker threads. Its own pool's threads get the OS default stack (macOS 512 KB,
// Windows 1 MB, Linux 8 MB), and its GLSL translator recurses deeply on big shaders: an overflow there kills the
// process (the WebGL conformance page complex-glsl-does-not-crash did on macOS). The bundle is built with
// angle_delegate_workers, so ANGLE hands its tasks to postWorkerTask: they run here, on threads with the same large
// stack on every host (a reservation; only the pages a task touches are committed), at most one per CPU.
constexpr size_t kWorkerStackBytes = size_t{64} << 20;

WorkerPool& Workers() {
  // Never destroyed: worker threads may still be running at exit.
  static WorkerPool* pool = new WorkerPool(kWorkerStackBytes, std::max(1u, std::thread::hardware_concurrency()));
  return *pool;
}

void PostWorkerTask(angle::PlatformMethods*, angle::PostWorkerTaskCallback callback, void* data) {
  Workers().Post(callback, data);
}

// Before eglInitialize, which creates ANGLE's worker pool.
void InstallWorkers(EGLDisplay display) {
  auto getPlatform = reinterpret_cast<angle::GetDisplayPlatformFunc>(eglGetProcAddress("ANGLEGetDisplayPlatform"));
  angle::PlatformMethods* methods = nullptr;
  if (!getPlatform || !getPlatform(display, angle::g_PlatformMethodNames, angle::g_NumPlatformMethods, nullptr,
                                   &methods) || !methods) {
    IWN_GL_LOG_WARN("GL: ANGLE's platform methods are unavailable; shaders compile on ANGLE's own worker threads");
    return;
  }
  methods->postWorkerTask = &PostWorkerTask;
}
#endif

AngleBundle Resolve() {
  AngleBundle b;
#if defined(IWN_GL_BUNDLED_ANGLE)
  for (const std::string& dir : CandidateDirs()) {
    if (Exists(dir + kSep + kEglLibrary)) {
      b.dir = dir;
      break;
    }
  }
  if (!b.dir.empty()) {
    b.eglLibrary = b.dir + kSep + kEglLibrary;
    b.glesLibrary = b.dir + kSep + kGlesLibrary;
  }
#if defined(_WIN32)
  b.backend = "d3d11";
#elif defined(__APPLE__)
  b.backend = "metal";
#else
  b.backend = "vulkan/lavapipe";
#endif
#endif
  return b;
}

AngleBundle& MutableAngle() {
  static AngleBundle bundle = Resolve();
  return bundle;
}

}  // namespace

const AngleBundle& Angle() { return MutableAngle(); }

void SetBundleDirectory(const std::string& dir) {
#if defined(IWN_GL_BUNDLED_ANGLE)
  ConfiguredDir() = dir;
#else
  (void)dir;
#endif
}

void* GlesLibraryHandle() {
#if defined(IWN_GL_BUNDLED_ANGLE)
  static void* handle = nullptr;
  static bool tried = false;
  if (!tried) {
    tried = true;
    std::string error;
    if (!Angle().glesLibrary.empty()) handle = OpenLibrary(Angle().glesLibrary, false, &error);
  }
  return handle;
#else
  return nullptr;
#endif
}

void* GlesSymbol(void* lib, const char* name) {
#if defined(IWN_GL_BUNDLED_ANGLE)
  return lib ? Symbol(lib, name) : nullptr;
#else
  (void)lib;
  (void)name;
  return nullptr;
#endif
}

const std::string& LastInitError() { return g_last_init_error; }
void SetLastInitError(const std::string& error) { g_last_init_error = error; }

#if defined(IWN_GL_BUNDLED_ANGLE)
EglFns& Egl() {
  static EglFns fns;
  return fns;
}

bool LoadEgl(std::string* error) {
  static bool loaded = false;
  static std::string lastError;
  if (loaded) return true;
  if (!lastError.empty()) {
    *error = lastError;
    return false;
  }
  const AngleBundle& b = Angle();
  auto fail = [&](const std::string& why) {
    lastError = "WebGL is unavailable: " + why;
    *error = lastError;
    return false;
  };
  if (b.dir.empty()) {
    std::string where;
    for (const std::string& d : CandidateDirs()) where += (where.empty() ? "" : ", ") + d;
    return fail(where.empty() ? std::string("no ANGLE bundle: install ") + kAnglePackage +
                                    " (an optional dependency of @iwer/native-node), or set IWN_ANGLE_DIR"
                              : "the ANGLE bundle was not found in " + where +
                                    ": reinstall " + kAnglePackage + ", or set IWN_ANGLE_DIR to a bundle "
                                    "(packages/angle/build.sh)");
  }
  std::string missing;
  for (const char* f : kBundleFiles) {
    if (!Exists(b.dir + kSep + f)) missing += (missing.empty() ? "" : ", ") + std::string(f);
  }
  if (!missing.empty()) return fail("the ANGLE bundle in " + b.dir + " is incomplete (missing " + missing + ")");
  std::string loadError;
  // BUNDLE.files, written by the build script: "<bytes> <sha256> <name>" per file (older bundles: "<bytes> <name>").
  // A truncated or partly copied library is reported here instead of faulting (SIGBUS) when it is mapped, and the
  // content hashes make the bundle build part of the shader-cache key. Without a manifest, each ELF library's
  // section table must at least lie inside the file.
  {
    FILE* manifest = iwn_fopen((b.dir + kSep + "BUNDLE.files").c_str(), "r");
    if (manifest) {
      char line[1024];
      while (fgets(line, sizeof(line), manifest)) {
        long long size = 0;
        char a[512] = {}, c[512] = {};
        const int n = sscanf(line, "%lld %511s %511s", &size, a, c);
        if (n < 2) continue;
        const std::string name = n == 3 ? c : a;
        iwn_stat_t st{};
        const std::string path = b.dir + kSep + name;
        if (iwn_stat(path.c_str(), &st) != 0 || static_cast<long long>(st.st_size) != size) {
          fclose(manifest);
          return fail("the ANGLE bundle in " + b.dir + " is damaged (" + name + " is not the size the bundle "
                      "recorded); reinstall " + kAnglePackage);
        }
        MutableAngle().build += (n == 3 ? std::string(a) : std::to_string(size)) + ",";
      }
      fclose(manifest);
    } else {
      for (const char* f : kBundleFiles) {
        std::string why;
        if (!ElfLooksComplete(b.dir + kSep + f, &why)) {
          return fail("the ANGLE bundle in " + b.dir + " is damaged (" + f + ": " + why +
                      "); reinstall " + kAnglePackage);
        }
      }
    }
  }
#if defined(__linux__)
  // The bundled Vulkan loader first, global, so ANGLE's dlopen("libvulkan.so.1") resolves to it by soname; the loader
  // then sees only the bundled lavapipe ICD (never a system driver), so rendering is the same on every Linux host.
  if (!OpenLibrary(b.dir + "/libvulkan.so.1", true, &loadError)) return fail(loadError);
  // The ICD itself, here, so a missing system library (libstdc++, libz) is named instead of surfacing later as
  // ANGLE's "no Vulkan driver"; the loader then reuses this mapping.
  // Lazy, as the Vulkan loader opens ICDs: lavapipe's X11 presentation entry points are never resolved headless.
  if (!OpenLibrary(b.dir + "/libvulkan_lvp.so", false, &loadError, true)) return fail(loadError);
  const std::string icd = b.dir + "/lvp_icd.json";
  setenv("VK_ICD_FILENAMES", icd.c_str(), 1);
  setenv("VK_DRIVER_FILES", icd.c_str(), 1);
  // No Vulkan layers: the host's implicit layers (Mesa's device_select, NVIDIA's optimus, overlays) would load into
  // this process and can break or change the bundled stack; explicit ones only come from these variables.
  setenv("VK_LOADER_LAYERS_DISABLE", "~all~", 1);
  for (const char* v : {"VK_INSTANCE_LAYERS", "VK_LOADER_LAYERS_ENABLE", "VK_LAYER_PATH", "VK_ADD_LAYER_PATH",
                        "VK_IMPLICIT_LAYER_PATH", "VK_ADD_IMPLICIT_LAYER_PATH"}) {
    unsetenv(v);
  }
#endif
  // Parallel compile/link: GL_KHR_parallel_shader_compile for WebGL, and shader compiles off the JS thread.
  // Shader variables start at zero, as WebGL requires: ANGLE does that by itself only for its WebGL contexts, and these
  // are not (see NewContext in egl_context.cc). An output the shader never writes read 255 on an Apple M1.
  {
    const char* cur = getenv("ANGLE_FEATURE_OVERRIDES_ENABLED");
    const std::string features = std::string(cur && *cur ? std::string(cur) + ":" : std::string()) +
                                 "enableParallelCompileAndLink:forceInitShaderVariables";
#if defined(_WIN32)
    _putenv_s("ANGLE_FEATURE_OVERRIDES_ENABLED", features.c_str());
#else
    setenv("ANGLE_FEATURE_OVERRIDES_ENABLED", features.c_str(), 1);
#endif
  }
  void* lib = OpenLibrary(b.eglLibrary, false, &loadError);
  if (!lib) return fail(loadError);
  EglFns& f = Egl();
#define IWN_EGL_SYM(field, name)                                         \
  f.field = reinterpret_cast<decltype(f.field)>(Symbol(lib, name));      \
  if (!f.field) return fail(b.eglLibrary + " has no " + name);
  IWN_EGL_SYM(GetProcAddress, "eglGetProcAddress")
  IWN_EGL_SYM(QueryString, "eglQueryString")
  IWN_EGL_SYM(GetDisplay, "eglGetDisplay")
  IWN_EGL_SYM(Initialize, "eglInitialize")
  IWN_EGL_SYM(Terminate, "eglTerminate")
  IWN_EGL_SYM(GetError, "eglGetError")
  IWN_EGL_SYM(BindAPI, "eglBindAPI")
  IWN_EGL_SYM(ChooseConfig, "eglChooseConfig")
  IWN_EGL_SYM(CreateContext, "eglCreateContext")
  IWN_EGL_SYM(DestroyContext, "eglDestroyContext")
  IWN_EGL_SYM(CreatePbufferSurface, "eglCreatePbufferSurface")
  IWN_EGL_SYM(DestroySurface, "eglDestroySurface")
  IWN_EGL_SYM(MakeCurrent, "eglMakeCurrent")
  IWN_EGL_SYM(GetCurrentDisplay, "eglGetCurrentDisplay")
  IWN_EGL_SYM(GetCurrentContext, "eglGetCurrentContext")
#undef IWN_EGL_SYM
  loaded = true;
  return true;
}

bool OpenAngleDisplay(EGLDisplay* display, EGLint* major, EGLint* minor) {
  auto getPlatformDisplay =
      reinterpret_cast<PFNEGLGETPLATFORMDISPLAYEXTPROC>(eglGetProcAddress("eglGetPlatformDisplayEXT"));
  if (!getPlatformDisplay) {
    SetLastInitError("WebGL is unavailable: ANGLE has no eglGetPlatformDisplayEXT");
    return false;
  }
  struct Choice {
    EGLint type, device;
    const char* name;
  };
  std::vector<Choice> choices;
#if defined(_WIN32)
  // D3D11 on the hardware adapter; WARP (Windows' D3D11 CPU rasterizer) when there is none or it fails.
  if (!ForceSoftware()) choices.push_back({EGL_PLATFORM_ANGLE_TYPE_D3D11_ANGLE, EGL_PLATFORM_ANGLE_DEVICE_TYPE_HARDWARE_ANGLE, "d3d11"});
  choices.push_back({EGL_PLATFORM_ANGLE_TYPE_D3D11_ANGLE, EGL_PLATFORM_ANGLE_DEVICE_TYPE_D3D_WARP_ANGLE, "d3d11/warp"});
#elif defined(__APPLE__)
  // Metal on the system default GPU. Every Mac macOS 13+ runs on has a Metal GPU (virtual machines get Apple's
  // paravirtual one), so there is no CPU fallback; IWN_GL_SOFTWARE=1 reports that instead of rendering differently.
  if (ForceSoftware()) {
    SetLastInitError("WebGL is unavailable: IWN_GL_SOFTWARE=1 asks for a CPU rasterizer, and macOS has none (ANGLE "
                     "renders on Metal); unset IWN_GL_SOFTWARE");
    return false;
  }
  choices.push_back({EGL_PLATFORM_ANGLE_TYPE_METAL_ANGLE, 0, "metal"});
#else
  // ANGLE's Vulkan backend on the bundled lavapipe; LoadEgl pointed the loader at its ICD. The offscreen
  // (surfaceless) display: no window-system surface extensions are needed from the driver.
  choices.push_back({EGL_PLATFORM_ANGLE_TYPE_VULKAN_ANGLE, 0, "vulkan/lavapipe"});
#endif
  std::string tried;
  for (const Choice& c : choices) {
    std::vector<EGLint> attrs = {EGL_PLATFORM_ANGLE_TYPE_ANGLE, c.type};
    if (c.device) attrs.insert(attrs.end(), {EGL_PLATFORM_ANGLE_DEVICE_TYPE_ANGLE, c.device});
#if defined(__linux__)
    attrs.insert(attrs.end(), {EGL_PLATFORM_ANGLE_NATIVE_PLATFORM_TYPE_ANGLE, EGL_PLATFORM_SURFACELESS_MESA});
#endif
    attrs.push_back(EGL_NONE);
    // The default native display (EGL_DEFAULT_DISPLAY is an integer 0 on macOS, where the parameter is a pointer).
    EGLDisplay d = getPlatformDisplay(EGL_PLATFORM_ANGLE_ANGLE, nullptr, attrs.data());
#if defined(IWN_GL_ANGLE_WORKERS)
    if (d != EGL_NO_DISPLAY) InstallWorkers(d);
#endif
    if (d != EGL_NO_DISPLAY && eglInitialize(d, major, minor)) {
      *display = d;
      MutableAngle().backend = c.name;
      IWN_GL_LOG_INFO("GL: ANGLE (%s) from %s", c.name, Angle().dir.c_str());
      return true;
    }
    tried += std::string(tried.empty() ? "" : ", ") + c.name;
  }
  SetLastInitError("WebGL is unavailable: ANGLE could not initialise a display (tried " + tried + ")");
  return false;
}
#endif

}  // namespace iwn::gl
