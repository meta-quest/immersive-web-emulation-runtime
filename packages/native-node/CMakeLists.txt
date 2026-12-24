# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.
#
# @iwer/native-node: the @iwer/native runtime modules as ONE Node addon (iwn_native.node).
#
# The modules are the same sources the template APK builds (../native/runtime/<module>), compiled against the V8
# headers of the Node that runs this build instead of the prebuilt V8 15.5. API differences between the two V8
# versions are absorbed by runtime/v8compat (iwn/v8_compat.h); nothing here patches module sources.
#
#   gl        WebGL 2 natives over the bundled ANGLE (@iwer/angle-<platform>, packages/angle/build.sh), with ImageBitmap uploads (IWN_GL_WITH_IMAGE)
#   image     decode (stb_image + libwebp) and the createImageBitmap pipeline
#   canvas2d  the Canvas 2D rasterizer and text (FreeType, HarfBuzz, WOFF2), drawing image handles directly
#   audio     the Web Audio engine and decoders (dr_mp3, libvorbis) with the null output device
#   storage   the durable localStorage KV file (and the SQLite backend the IndexedDB prelude uses)
#
# Build (scripts/build.mjs wraps this):
#   cmake -S . -B build -G Ninja -DIWN_THIRD_PARTY_DIR=<dir> -DIWN_ANGLE_DIR=<bundle> && ninja -C build -j 16
# Windows: clang-cl (CC=clang-cl CXX=clang-cl) in a Visual Studio x64 developer environment, plus Node's headers and
# node.lib (-DNODE_INCLUDE_DIR, -DNODE_LIB; scripts/build.mjs downloads them for the running Node). The C/C++ runtime
# is linked dynamically (/MD): the addon imports vcruntime140(_1).dll, msvcp140.dll and the UCRT's api-ms-win-crt-* sets,
# which the Visual C++ Redistributable and Windows provide; none of them ships (src/vc-runtime.ts reports a missing
# Redistributable when the addon fails to load).
cmake_minimum_required(VERSION 3.22)
# Windows: the dynamic release C/C++ runtime (/MD) for every target (CMP0091, NEW since CMake 3.15).
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreadedDLL")
# macOS: the oldest release the addon loads on, the same as the ANGLE bundle's (packages/angle/build.sh).
set(CMAKE_OSX_DEPLOYMENT_TARGET "13.0" CACHE STRING "Minimum macOS version")
project(iwer_native_node LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

if(ANDROID OR NOT CMAKE_SYSTEM_NAME MATCHES "^(Linux|Darwin|Windows)$")
  message(FATAL_ERROR "@iwer/native-node builds for Linux, macOS and Windows hosts here (see README.md, Platforms)")
endif()
if(WIN32)
  if(NOT CMAKE_CXX_COMPILER_ID STREQUAL "Clang" OR NOT CMAKE_CXX_COMPILER_FRONTEND_VARIANT STREQUAL "MSVC")
    message(FATAL_ERROR "Windows: build with clang-cl (CC=clang-cl CXX=clang-cl), the compiler the prebuilds use")
  endif()
  # The defines and options every Windows translation unit gets (Node's addon conventions, quiet CRT deprecations,
  # math constants, and C++ exceptions as the sources expect them).
  add_compile_definitions(_CRT_SECURE_NO_WARNINGS _CRT_NONSTDC_NO_DEPRECATE NOMINMAX WIN32_LEAN_AND_MEAN
    _USE_MATH_DEFINES USING_V8_SHARED=1 USING_UV_SHARED=1 BUILDING_NODE_EXTENSION=1)
  # The dynamic runtime is the host's Redistributable, which may be older than this toolset (14.44): keep std::mutex's
  # constructor non-constexpr, as Microsoft documents for binaries that can meet an msvcp140.dll before 14.40 (VS 2022
  # 17.10), where a constexpr-constructed mutex crashes on lock.
  add_compile_definitions(_DISABLE_CONSTEXPR_MUTEX_CONSTRUCTOR)
  add_compile_options(/EHsc /utf-8)
endif()

get_filename_component(IWN_NATIVE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../native" ABSOLUTE)
set(IWN_RUNTIME_DIR "${IWN_NATIVE_DIR}/runtime")
set(IWN_THIRD_PARTY_DIR "$ENV{IWN_THIRD_PARTY_DIR}" CACHE PATH "Upstream third-party source trees (README.md, Building)")
if(NOT IWN_THIRD_PARTY_DIR OR NOT EXISTS "${IWN_THIRD_PARTY_DIR}")
  message(FATAL_ERROR "Set IWN_THIRD_PARTY_DIR to the third-party source directory (README.md, Building)")
endif()

if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
  add_compile_options("SHELL:-include \"${CMAKE_CURRENT_SOURCE_DIR}/src/glibc-compat.h\"")
endif()

# __FILE__ without the build machine's folders: the same source gives the same addon from any folder, and no home
# directory ends up in a published file.
function(iwn_map_path from to)
  if(WIN32)
    file(TO_NATIVE_PATH "${from}/" from)
    add_compile_options("/clang:-ffile-prefix-map=${from}=${to}/")
  else()
    add_compile_options("-ffile-prefix-map=${from}/=${to}/")
  endif()
endfunction()
get_filename_component(_iwn_packages "${CMAKE_CURRENT_SOURCE_DIR}/.." ABSOLUTE)
iwn_map_path("${_iwn_packages}" packages)
iwn_map_path("${IWN_THIRD_PARTY_DIR}" third_party)

# --- Node's V8 -----------------------------------------------------------------------------------------------------
# The headers and the V8 build flags come from the Node binary that will load the addon (NODE_EXECUTABLE). The flags
# change object layout (pointer compression, sandbox), so they are read from process.config, never assumed.
find_program(NODE_EXECUTABLE node REQUIRED)
execute_process(
  COMMAND "${NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/scripts/node-v8-config.mjs"
  OUTPUT_VARIABLE _iwn_node_config OUTPUT_STRIP_TRAILING_WHITESPACE
  RESULT_VARIABLE _iwn_node_config_rc)
if(NOT _iwn_node_config_rc EQUAL 0)
  message(FATAL_ERROR "scripts/node-v8-config.mjs failed with ${NODE_EXECUTABLE}")
endif()
string(REPLACE "\n" ";" _iwn_node_config "${_iwn_node_config}")
foreach(_line IN LISTS _iwn_node_config)
  if(_line MATCHES "^([A-Z0-9_]+)=(.*)$")
    set(IWN_NODE_${CMAKE_MATCH_1} "${CMAKE_MATCH_2}")
  endif()
endforeach()
set(NODE_INCLUDE_DIR "${IWN_NODE_INCLUDE_DIR}" CACHE PATH "Node headers (<prefix>/include/node)")
if(NOT EXISTS "${NODE_INCLUDE_DIR}/node.h")
  message(FATAL_ERROR "node.h not found in ${NODE_INCLUDE_DIR}; set NODE_INCLUDE_DIR to <node prefix>/include/node")
endif()
if(WIN32)
  # Node for Windows ships no headers and no import library: scripts/build.mjs fetches both for the running Node.
  set(NODE_LIB "" CACHE FILEPATH "node.lib of the Node that loads the addon (Windows)")
  if(NOT EXISTS "${NODE_LIB}")
    message(FATAL_ERROR "Windows: set NODE_LIB to node.lib of Node ${IWN_NODE_VERSION} (scripts/build.mjs does)")
  endif()
endif()
message(STATUS "iwer-native-node: Node ${IWN_NODE_VERSION}, V8 ${IWN_NODE_V8_VERSION}, ABI ${IWN_NODE_ABI}")

add_library(iwn_v8 INTERFACE)
# The compat directory first: it supplies the headers Node does not ship (v8-fast-api-calls.h for V8 13.6).
target_include_directories(iwn_v8 SYSTEM INTERFACE
  "${IWN_RUNTIME_DIR}/v8compat/include"
  "${IWN_RUNTIME_DIR}/v8compat/node-v8-${IWN_NODE_V8_MAJOR_MINOR}"
  "${NODE_INCLUDE_DIR}")
target_compile_definitions(iwn_v8 INTERFACE IWN_V8_NODE=1 ${IWN_NODE_V8_DEFINES})
add_library(iwn::v8 ALIAS iwn_v8)

# --- Runtime modules -------------------------------------------------------------------------------------------------
set(IWN_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(IWN_GL_HOST_TESTS OFF CACHE BOOL "" FORCE)
set(IWN_GL_WITH_V8 ON CACHE BOOL "" FORCE)
set(IWN_IMAGE_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(IWN_IMAGE_WITH_WEBP ON CACHE BOOL "" FORCE)
set(IWN_CANVAS2D_V8 ON CACHE BOOL "" FORCE)
set(IWN_CANVAS2D_TESTS OFF CACHE BOOL "" FORCE)
set(IWN_AUDIO_V8_BINDING ON CACHE BOOL "" FORCE)
set(IWN_STORAGE_BUILD_TESTS OFF CACHE BOOL "" FORCE)
# Order matters as in runtime/CMakeLists.txt: image before gl's generator expressions resolve and before canvas2d.
add_subdirectory("${IWN_RUNTIME_DIR}/image" image)
add_subdirectory("${IWN_RUNTIME_DIR}/gl" gl)
add_subdirectory("${IWN_RUNTIME_DIR}/canvas2d" canvas2d)
add_subdirectory("${IWN_RUNTIME_DIR}/audio" audio)
add_subdirectory("${IWN_RUNTIME_DIR}/storage" storage)

foreach(_t iwn_image_v8 iwn_gl iwn_canvas2d iwn_audio iwn_storage)
  if(NOT TARGET ${_t})
    message(FATAL_ERROR "runtime module target ${_t} was not configured (check IWN_THIRD_PARTY_DIR)")
  endif()
endforeach()

# Windows: the modules' GCC-style warning sets mean -Weverything to clang-cl (and the section flags have no clang-cl
# spelling); their targets get the compiler's default warnings instead, and targets compiled from the third-party
# sources none (thousands of upstream warnings otherwise bury ours in CI logs).
if(WIN32)
  foreach(_dir image gl canvas2d audio storage)
    get_property(_targets DIRECTORY "${IWN_RUNTIME_DIR}/${_dir}" PROPERTY BUILDSYSTEM_TARGETS)
    get_property(_subdirs DIRECTORY "${IWN_RUNTIME_DIR}/${_dir}" PROPERTY SUBDIRECTORIES)
    foreach(_sub IN LISTS _subdirs)
      get_property(_more DIRECTORY "${_sub}" PROPERTY BUILDSYSTEM_TARGETS)
      list(APPEND _targets ${_more})
    endforeach()
    foreach(_t IN LISTS _targets)
      get_target_property(_type ${_t} TYPE)
      if(_type STREQUAL "INTERFACE_LIBRARY")
        continue()
      endif()
      get_target_property(_opts ${_t} COMPILE_OPTIONS)
      if(_opts)
        list(REMOVE_ITEM _opts -Wall -Wextra -ffunction-sections -fdata-sections)
        set_target_properties(${_t} PROPERTIES COMPILE_OPTIONS "${_opts}")
      endif()
      get_target_property(_srcs ${_t} SOURCES)
      list(GET _srcs 0 _first)
      file(TO_CMAKE_PATH "${IWN_THIRD_PARTY_DIR}" _tp)
      file(TO_CMAKE_PATH "${_first}" _first)
      string(FIND "${_first}" "${_tp}/" _pos)
      if(_pos EQUAL 0)
        target_compile_options(${_t} PRIVATE -w)
      endif()
    endforeach()
  endforeach()
endif()

# --- The addon -------------------------------------------------------------------------------------------------------
add_library(iwn_native_node MODULE src/addon.cc src/loop_host.cc)
target_include_directories(iwn_native_node PRIVATE
  "${IWN_RUNTIME_DIR}/net/include"
  "${IWN_RUNTIME_DIR}/canvas2d/binding"
  "${IWN_RUNTIME_DIR}/audio/include")
target_link_libraries(iwn_native_node PRIVATE iwn_v8 iwn_image_v8 iwn_gl iwn_canvas2d iwn_audio iwn_storage)
target_compile_definitions(iwn_native_node PRIVATE
  NODE_GYP_MODULE_NAME=iwn_native
  IWN_NATIVE_NODE_VERSION="${IWN_NODE_NATIVE_NODE_VERSION}")
if(NOT WIN32)
  target_compile_options(iwn_native_node PRIVATE -Wall -Wextra -Wno-unused-parameter)
endif()
set_target_properties(iwn_native_node PROPERTIES
  PREFIX "" SUFFIX ".node" OUTPUT_NAME iwn_native
  CXX_VISIBILITY_PRESET hidden VISIBILITY_INLINES_HIDDEN ON)
# Node's symbols resolve against the loading process; everything else must be defined in the addon.
if(APPLE)
  target_link_options(iwn_native_node PRIVATE -undefined dynamic_lookup -Wl,-dead_strip)
elseif(WIN32)
  # Node's exports come from node.exe through node.lib (delay-loaded, as node-gyp links addons).
  target_link_libraries(iwn_native_node PRIVATE "${NODE_LIB}" delayimp winmm ws2_32 user32 advapi32 ole32 shell32
    bcrypt)
  # /Brepro: a hash instead of the link time in the PE header, so the same source gives the same file.
  target_link_options(iwn_native_node PRIVATE /DELAYLOAD:node.exe /OPT:REF /OPT:ICF /Brepro)
else()
  target_link_options(iwn_native_node PRIVATE -Wl,--allow-shlib-undefined -Wl,--exclude-libs,ALL -Wl,--gc-sections)
endif()
