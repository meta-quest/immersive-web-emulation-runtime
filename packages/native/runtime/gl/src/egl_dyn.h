/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Host builds (IWN_GL_BUNDLED_ANGLE): WebGL renders through ANGLE, which a per-platform package ships, so
// the same natives behave the same on every host OS. EGL is loaded at run time from the bundle (never the system's)
// and ANGLE's backend is chosen per platform:
//
//   Linux    ANGLE's Vulkan backend on the bundled lavapipe ICD (Mesa's CPU Vulkan driver): no GPU or system GL needed
//   Windows  ANGLE's D3D11 backend on the hardware adapter, or WARP (Windows' D3D11 CPU rasterizer) when there is
//            none; IWN_GL_SOFTWARE=1 forces WARP
//   macOS    ANGLE's Metal backend on the system GPU (no CPU fallback: every Mac macOS 13+ runs on has Metal)
//
// The bundle directory is IWN_ANGLE_DIR when set (development builds), else the one the host passes (@iwer/native-node:
// the installed @iwer/angle-<platform> package's bundle/). Android uses the platform's EGL and none of this.
//
// Include this header after <EGL/egl.h>: it maps this module's egl* calls onto the loaded table.
#pragma once

#include <EGL/egl.h>
#include <EGL/eglext.h>

#include <string>

namespace iwn::gl {

struct AngleBundle {
  std::string dir;          // the bundle directory ("" when none was found)
  std::string eglLibrary;   // dir/libEGL_angle.so | .dll | .dylib
  std::string glesLibrary;  // dir/libGLESv2_angle.so (GLES entry points: dlsym before eglGetProcAddress)
  std::string backend;      // ANGLE backend in use: "vulkan/lavapipe", "d3d11", "d3d11/warp", "metal" (logs, cache key)
  std::string build;        // the bundle's file hashes from BUNDLE.files: tells bundle builds apart (cache key)
};

// The bundle for this process (resolved at first use; `backend` is final once a display is open). Its directory is
// IWN_ANGLE_DIR when set, else the one the host configured (SetBundleDirectory, before the first use).
const AngleBundle& Angle();
void SetBundleDirectory(const std::string& dir);

// The bundle's GLES library (opened once; null without a bundle) and a symbol from it: GLES entry points are looked
// up there before eglGetProcAddress.
void* GlesLibraryHandle();
void* GlesSymbol(void* lib, const char* name);

#if defined(IWN_GL_BUNDLED_ANGLE)
struct EglFns {
  decltype(&::eglGetProcAddress) GetProcAddress = nullptr;
  decltype(&::eglQueryString) QueryString = nullptr;
  decltype(&::eglGetDisplay) GetDisplay = nullptr;
  decltype(&::eglInitialize) Initialize = nullptr;
  decltype(&::eglTerminate) Terminate = nullptr;
  decltype(&::eglGetError) GetError = nullptr;
  decltype(&::eglBindAPI) BindAPI = nullptr;
  decltype(&::eglChooseConfig) ChooseConfig = nullptr;
  decltype(&::eglCreateContext) CreateContext = nullptr;
  decltype(&::eglDestroyContext) DestroyContext = nullptr;
  decltype(&::eglCreatePbufferSurface) CreatePbufferSurface = nullptr;
  decltype(&::eglDestroySurface) DestroySurface = nullptr;
  decltype(&::eglMakeCurrent) MakeCurrent = nullptr;
  decltype(&::eglGetCurrentDisplay) GetCurrentDisplay = nullptr;
  decltype(&::eglGetCurrentContext) GetCurrentContext = nullptr;
};

EglFns& Egl();
// Loads ANGLE's EGL from the bundle once. False with *error set (a message for the developer: what is missing and
// where it was looked for) when the bundle is incomplete or does not load.
bool LoadEgl(std::string* error);
// Opens and initialises ANGLE's display for this platform (with its fallback, see above). False with
// LastInitError() set.
bool OpenAngleDisplay(EGLDisplay* display, EGLint* major, EGLint* minor);
#endif

// Why WebGL is unavailable in this process ("" if GL initialised or was never tried).
const std::string& LastInitError();
void SetLastInitError(const std::string& error);

}  // namespace iwn::gl

#if defined(IWN_GL_BUNDLED_ANGLE)
#define eglGetProcAddress (::iwn::gl::Egl().GetProcAddress)
#define eglQueryString (::iwn::gl::Egl().QueryString)
#define eglGetDisplay (::iwn::gl::Egl().GetDisplay)
#define eglInitialize (::iwn::gl::Egl().Initialize)
#define eglTerminate (::iwn::gl::Egl().Terminate)
#define eglGetError (::iwn::gl::Egl().GetError)
#define eglBindAPI (::iwn::gl::Egl().BindAPI)
#define eglChooseConfig (::iwn::gl::Egl().ChooseConfig)
#define eglCreateContext (::iwn::gl::Egl().CreateContext)
#define eglDestroyContext (::iwn::gl::Egl().DestroyContext)
#define eglCreatePbufferSurface (::iwn::gl::Egl().CreatePbufferSurface)
#define eglDestroySurface (::iwn::gl::Egl().DestroySurface)
#define eglMakeCurrent (::iwn::gl::Egl().MakeCurrent)
#define eglGetCurrentDisplay (::iwn::gl::Egl().GetCurrentDisplay)
#define eglGetCurrentContext (::iwn::gl::Egl().GetCurrentContext)
#endif
