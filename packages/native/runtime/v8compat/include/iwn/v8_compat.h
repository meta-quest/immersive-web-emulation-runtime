/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The one place the runtime modules absorb V8 API differences between the V8 they are written against (15.5, the
// prebuilt libv8android.so the template APK ships) and the V8 inside Node, which packages/native-node builds the same
// modules against (Node 24: V8 13.6). Module code calls these helpers instead of the version-specific V8 API, so
// both builds compile the same sources with no patches.
//
// Every supported V8 line is listed explicitly. A V8 that is neither is rejected at compile time rather than guessed
// at: verify the APIs below against its headers, then add its row.
//
//   API                                 V8 13.6 (Node 24)                       V8 15.5 (APK)
//   tagged internal fields              Set/GetAlignedPointerInInternalField    same, with an EmbedderDataTypeTag
//                                       (untagged)
//   String::Write* with uint32 offsets  WriteV2 / WriteOneByteV2 / WriteUtf8V2  Write / WriteOneByte / WriteUtf8
//   ExternalMemoryAccounter             not shipped: Isolate::Adjust...Memory   <v8-external-memory-accounter.h>
//   v8-fast-api-calls.h                 not shipped: v8compat/node-v8-13.6/     shipped
#ifndef IWN_V8_COMPAT_H_
#define IWN_V8_COMPAT_H_

#include <v8-isolate.h>
#include <v8-object.h>
#include <v8-primitive.h>
#include <v8-version.h>

#include <cstddef>
#include <cstdint>

#if V8_MAJOR_VERSION == 13 && V8_MINOR_VERSION == 6
#define IWN_V8_LEGACY_13_6 1
#elif V8_MAJOR_VERSION == 15 && V8_MINOR_VERSION == 5
#define IWN_V8_LEGACY_13_6 0
#include <v8-external-memory-accounter.h>
#else
#error "iwn/v8_compat.h: this V8 version is not verified; check the API table above against its headers and add it"
#endif

namespace iwn::v8compat {

// --- Internal fields ---------------------------------------------------------------------------------------------
#if IWN_V8_LEGACY_13_6
// V8 13.6 has no type tags: the tag is accepted and ignored, so callers keep one spelling.
using EmbedderDataTypeTag = uint16_t;
inline constexpr EmbedderDataTypeTag kEmbedderDataTypeTagDefault = 0;

inline void SetAlignedPointerInInternalField(v8::Local<v8::Object> object, int index, void* value,
                                             EmbedderDataTypeTag) {
  object->SetAlignedPointerInInternalField(index, value);
}
inline void* GetAlignedPointerFromInternalField(v8::Local<v8::Object> object, int index, EmbedderDataTypeTag) {
  return object->GetAlignedPointerFromInternalField(index);
}
#else
using EmbedderDataTypeTag = v8::EmbedderDataTypeTag;
inline constexpr EmbedderDataTypeTag kEmbedderDataTypeTagDefault = v8::kEmbedderDataTypeTagDefault;

inline void SetAlignedPointerInInternalField(v8::Local<v8::Object> object, int index, void* value,
                                             EmbedderDataTypeTag tag) {
  object->SetAlignedPointerInInternalField(index, value, tag);
}
inline void* GetAlignedPointerFromInternalField(v8::Local<v8::Object> object, int index, EmbedderDataTypeTag tag) {
  return object->GetAlignedPointerFromInternalField(index, tag);
}
#endif

// --- String contents ---------------------------------------------------------------------------------------------
// Copies `length` UTF-16 code units starting at `offset` (no terminator).
inline void WriteTwoByte(v8::Isolate* isolate, v8::Local<v8::String> s, uint32_t offset, uint32_t length,
                         uint16_t* buffer) {
#if IWN_V8_LEGACY_13_6
  s->WriteV2(isolate, offset, length, buffer);
#else
  s->Write(isolate, offset, length, buffer);
#endif
}

// Copies `length` Latin-1 characters starting at `offset` (the string must be one-byte; no terminator).
inline void WriteOneByte(v8::Isolate* isolate, v8::Local<v8::String> s, uint32_t offset, uint32_t length,
                         uint8_t* buffer) {
#if IWN_V8_LEGACY_13_6
  s->WriteOneByteV2(isolate, offset, length, buffer);
#else
  s->WriteOneByte(isolate, offset, length, buffer);
#endif
}

// Writes the string as UTF-8 into `buffer` (at most `capacity` bytes, no terminator); returns the bytes written.
inline size_t WriteUtf8(v8::Isolate* isolate, v8::Local<v8::String> s, char* buffer, size_t capacity) {
#if IWN_V8_LEGACY_13_6
  return s->WriteUtf8V2(isolate, buffer, capacity);
#else
  return s->WriteUtf8(isolate, buffer, capacity);
#endif
}

// UTF-8 length in bytes.
inline size_t Utf8Length(v8::Isolate* isolate, v8::Local<v8::String> s) {
#if IWN_V8_LEGACY_13_6
  return s->Utf8LengthV2(isolate);
#else
  return static_cast<size_t>(s->Utf8Length(isolate));
#endif
}

// --- External memory ---------------------------------------------------------------------------------------------
#if IWN_V8_LEGACY_13_6
// The accounter's contract (a balance per owner; Increase/Decrease/Update) over the isolate-wide counter of V8 13.6.
class ExternalMemoryAccounter {
 public:
  ExternalMemoryAccounter() = default;
  ExternalMemoryAccounter(const ExternalMemoryAccounter&) = delete;
  ExternalMemoryAccounter& operator=(const ExternalMemoryAccounter&) = delete;

  void Increase(v8::Isolate* isolate, size_t size) {
    amount_ += size;
    isolate->AdjustAmountOfExternalAllocatedMemory(static_cast<int64_t>(size));
  }
  void Decrease(v8::Isolate* isolate, size_t size) {
    if (size > amount_) size = amount_;
    amount_ -= size;
    isolate->AdjustAmountOfExternalAllocatedMemory(-static_cast<int64_t>(size));
  }
  void Update(v8::Isolate* isolate, int64_t delta) {
    if (delta >= 0) {
      Increase(isolate, static_cast<size_t>(delta));
    } else {
      Decrease(isolate, static_cast<size_t>(-delta));
    }
  }

 private:
  size_t amount_ = 0;
};
#else
using ExternalMemoryAccounter = v8::ExternalMemoryAccounter;
#endif

}  // namespace iwn::v8compat

#endif  // IWN_V8_COMPAT_H_
