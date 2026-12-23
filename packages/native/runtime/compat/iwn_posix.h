/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// The few POSIX facilities the runtime modules use (files and directories, free space, memory-mapped reads,
// semaphores, monotonic and wall clocks, thread names), on POSIX hosts as themselves and on Windows as small shims
// over the Win32/CRT equivalents (macOS lacks two: unnamed semaphores and fdatasync, shimmed below too), so module
// sources stay one code path. Included by relative path from the modules (runtime/<module>/src/*.cc:
// "../../compat/iwn_posix.h"), so no build changes per module.
//
// Paths are UTF-8 everywhere. Windows' narrow calls (open, stat, fopen, LoadLibraryA...) read them in the system's code
// page instead, so a folder such as C:\\Users\\Zoë is not found: the modules use the iwn_* calls below, which are the
// plain POSIX calls on every other host.
//   iwn_open, iwn_stat (iwn_stat_t), iwn_access, iwn_unlink, iwn_mkdir, iwn_fopen
//   iwn_getenv(name)             a path from the environment, as UTF-8 ("" when unset)
//   iwn_last_separator(path)     the last '/' (Windows: or '\\'), std::string::npos without one
//   iwn_off_t, iwn_lseek         64-bit file offsets (Windows' off_t has 32 bits)
//   iwn_replace_file(from, to)   rename that atomically replaces an existing `to`. Windows refuses it while either file is
//                                open without delete sharing, as every file opened here is: close both first
//   iwn_set_thread_name(name)    names the calling thread (debuggers, crash reports)
//   iwn_start_thread(stack, fn, arg)  a detached thread with a stack of the given size on every host (the OS defaults
//                                differ: macOS 512 KB, Windows 1 MB, Linux 8 MB); false if it could not start
#pragma once

#if !defined(_WIN32)

#include <cstdio>
#include <cstdlib>
#include <string>

#include <dirent.h>
#include <fcntl.h>
#include <pthread.h>
#if !defined(__APPLE__)
#include <semaphore.h>
#endif
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

#include <cstdio>
#include <ctime>

#if defined(__linux__) || defined(__ANDROID__)
#include <sys/prctl.h>
#endif

using iwn_stat_t = struct stat;
using iwn_off_t = off_t;
inline int iwn_open(const char* path, int flags, int mode = 0) { return open(path, flags, mode); }
inline int iwn_stat(const char* path, iwn_stat_t* st) { return stat(path, st); }
inline int iwn_access(const char* path, int mode) { return access(path, mode); }
inline int iwn_unlink(const char* path) { return unlink(path); }
inline int iwn_mkdir(const char* path, int mode) { return mkdir(path, static_cast<mode_t>(mode)); }
inline FILE* iwn_fopen(const char* path, const char* mode) { return std::fopen(path, mode); }
inline off_t iwn_lseek(int fd, iwn_off_t offset, int whence) { return lseek(fd, offset, whence); }
inline std::string iwn_getenv(const char* name) {
  const char* v = std::getenv(name);
  return v ? v : "";
}
inline size_t iwn_last_separator(const std::string& path) { return path.rfind('/'); }
inline int iwn_replace_file(const char* from, const char* to) { return std::rename(from, to); }

#if defined(__APPLE__)
// macOS declares no fdatasync: fsync, which writes the data (and metadata) to the drive as fdatasync does on Linux.
inline int fdatasync(int fd) { return fsync(fd); }
#endif

inline void iwn_set_thread_name(const char* name) {
#if defined(__APPLE__)
  pthread_setname_np(name);
#else
  pthread_setname_np(pthread_self(), name);
#endif
}

inline bool iwn_start_thread(size_t stack_bytes, void (*fn)(void*), void* arg) {
  struct Start {
    void (*fn)(void*);
    void* arg;
    static void* Run(void* p) {
      Start s = *static_cast<Start*>(p);
      delete static_cast<Start*>(p);
      s.fn(s.arg);
      return nullptr;
    }
  };
  pthread_attr_t attr;
  if (pthread_attr_init(&attr) != 0) return false;
  pthread_attr_setstacksize(&attr, stack_bytes);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  pthread_t thread;
  Start* start = new Start{fn, arg};
  const bool ok = pthread_create(&thread, &attr, &Start::Run, start) == 0;
  pthread_attr_destroy(&attr);
  if (!ok) delete start;
  return ok;
}

#else  // _WIN32

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <direct.h>
#include <fcntl.h>
#include <io.h>
#include <process.h>
#include <sys/stat.h>
#include <sys/types.h>

#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <ctime>
#include <mutex>
#include <string>

// Every open() in the modules passes O_CLOEXEC; on Windows it also selects binary mode (no CRLF translation).
#ifndef O_CLOEXEC
#define O_CLOEXEC (_O_BINARY | _O_NOINHERIT)
#endif
#ifndef S_ISDIR
#define S_ISDIR(m) (((m) & _S_IFMT) == _S_IFDIR)
#endif
#ifndef S_ISREG
#define S_ISREG(m) (((m) & _S_IFMT) == _S_IFREG)
#endif
#ifndef F_OK
#define F_OK 0
#endif
// Directories cannot be opened as files on Windows; callers that fsync a directory skip it there (NTFS journals
// metadata itself).
#ifndef O_DIRECTORY
#define O_DIRECTORY 0
#endif
#include <basetsd.h>
typedef SSIZE_T ssize_t;

inline std::wstring iwn_wide(const char* utf8) {
  const int n = MultiByteToWideChar(CP_UTF8, 0, utf8, -1, nullptr, 0);
  if (n <= 1) return std::wstring();
  std::wstring out(static_cast<size_t>(n - 1), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, utf8, -1, out.data(), n);
  return out;
}
inline std::string iwn_utf8(const wchar_t* wide) {
  const int n = WideCharToMultiByte(CP_UTF8, 0, wide, -1, nullptr, 0, nullptr, nullptr);
  if (n <= 1) return std::string();
  std::string out(static_cast<size_t>(n - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, wide, -1, out.data(), n, nullptr, nullptr);
  return out;
}

using iwn_stat_t = struct _stat64;
using iwn_off_t = long long;
inline int iwn_open(const char* path, int flags, int mode = 0) { return _wopen(iwn_wide(path).c_str(), flags, mode); }
inline int iwn_stat(const char* path, iwn_stat_t* st) {
  const std::wstring wide = iwn_wide(path);
  const int rc = _wstat64(wide.c_str(), st);
  // The C runtime takes the times through the local time zone (and a TZ variable) and can be off by hours: st_mtime from
  // the file system's own UTC time, in 100 ns since 1601, so it compares with time().
  WIN32_FILE_ATTRIBUTE_DATA data;
  if (rc == 0 && GetFileAttributesExW(wide.c_str(), GetFileExInfoStandard, &data)) {
    const unsigned long long ticks =
        static_cast<unsigned long long>(data.ftLastWriteTime.dwHighDateTime) << 32 | data.ftLastWriteTime.dwLowDateTime;
    st->st_mtime = static_cast<__time64_t>(ticks / 10000000) - 11644473600;
  }
  return rc;
}
inline int iwn_access(const char* path, int mode) { return _waccess(iwn_wide(path).c_str(), mode); }
inline int iwn_unlink(const char* path) { return _wunlink(iwn_wide(path).c_str()); }
inline int iwn_mkdir(const char* path, int /*mode*/) { return _wmkdir(iwn_wide(path).c_str()); }
inline FILE* iwn_fopen(const char* path, const char* mode) {
  return _wfopen(iwn_wide(path).c_str(), iwn_wide(mode).c_str());
}
inline iwn_off_t iwn_lseek(int fd, iwn_off_t offset, int whence) { return _lseeki64(fd, offset, whence); }
inline std::string iwn_getenv(const char* name) {
  const wchar_t* v = _wgetenv(iwn_wide(name).c_str());
  return v ? iwn_utf8(v) : std::string();
}
inline size_t iwn_last_separator(const std::string& path) { return path.find_last_of("/\\"); }

inline int iwn_replace_file(const char* from, const char* to) {
  const std::wstring a = iwn_wide(from), b = iwn_wide(to);
  // Another process may have the target open for a moment (a session loading the shared shader cache, a virus scanner).
  for (int tries = 0;; ++tries) {
    if (MoveFileExW(a.c_str(), b.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return 0;
    const DWORD error = GetLastError();
    const bool in_use = error == ERROR_SHARING_VIOLATION || error == ERROR_ACCESS_DENIED || error == ERROR_LOCK_VIOLATION;
    if (in_use && tries < 10) {
      Sleep(10);
      continue;
    }
    errno = in_use                                                              ? EACCES
            : error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND    ? ENOENT
            : error == ERROR_DISK_FULL || error == ERROR_HANDLE_DISK_FULL       ? ENOSPC
                                                                                : EIO;
    return -1;
  }
}

inline void iwn_set_thread_name(const char* name) {
  wchar_t wide[64] = {};
  MultiByteToWideChar(CP_UTF8, 0, name, -1, wide, 63);
  SetThreadDescription(GetCurrentThread(), wide);
}

inline bool iwn_start_thread(size_t stack_bytes, void (*fn)(void*), void* arg) {
  struct Start {
    void (*fn)(void*);
    void* arg;
    static DWORD WINAPI Run(LPVOID p) {
      Start s = *static_cast<Start*>(p);
      delete static_cast<Start*>(p);
      s.fn(s.arg);
      return 0;
    }
  };
  Start* start = new Start{fn, arg};
  // The size is a reservation: pages are committed as the stack grows, as on POSIX.
  HANDLE thread = CreateThread(nullptr, stack_bytes, &Start::Run, start, STACK_SIZE_PARAM_IS_A_RESERVATION, nullptr);
  if (!thread) {
    delete start;
    return false;
  }
  CloseHandle(thread);
  return true;
}

inline int getpid() { return _getpid(); }
inline int fsync(int fd) { return _commit(fd); }
inline int fdatasync(int fd) { return _commit(fd); }
inline int ftruncate(int fd, long long size) { return _chsize_s(fd, size) == 0 ? 0 : -1; }
inline long long pwrite(int fd, const void* buf, size_t n, long long offset) {
  if (_lseeki64(fd, offset, SEEK_SET) < 0) return -1;
  return _write(fd, buf, static_cast<unsigned>(n));
}

// clock_gettime: CLOCK_MONOTONIC from the performance counter, CLOCK_REALTIME from the C11 wall clock.
#ifndef CLOCK_REALTIME
#define CLOCK_REALTIME 0
#endif
#ifndef CLOCK_MONOTONIC
#define CLOCK_MONOTONIC 1
#endif
inline int clock_gettime(int clock, struct timespec* ts) {
  if (clock == CLOCK_REALTIME) return timespec_get(ts, TIME_UTC) == TIME_UTC ? 0 : -1;
  LARGE_INTEGER freq, now;
  QueryPerformanceFrequency(&freq);
  QueryPerformanceCounter(&now);
  ts->tv_sec = static_cast<time_t>(now.QuadPart / freq.QuadPart);
  ts->tv_nsec = static_cast<long>((now.QuadPart % freq.QuadPart) * 1000000000LL / freq.QuadPart);
  return 0;
}

// Read-only private mappings of a file descriptor (fonts, audio assets).
#define PROT_READ 1
#define MAP_PRIVATE 2
#define MAP_FAILED (reinterpret_cast<void*>(-1))
inline void* mmap(void*, size_t length, int, int, int fd, long long offset) {
  HANDLE file = reinterpret_cast<HANDLE>(_get_osfhandle(fd));
  if (file == INVALID_HANDLE_VALUE || length == 0) return MAP_FAILED;
  HANDLE mapping = CreateFileMappingW(file, nullptr, PAGE_READONLY, 0, 0, nullptr);
  if (!mapping) return MAP_FAILED;
  void* view = MapViewOfFile(mapping, FILE_MAP_READ, static_cast<DWORD>(offset >> 32),
                             static_cast<DWORD>(offset & 0xffffffff), length);
  CloseHandle(mapping);  // the view keeps the mapping alive
  return view ? view : MAP_FAILED;
}
inline int munmap(void* addr, size_t) { return UnmapViewOfFile(addr) ? 0 : -1; }

// statvfs: free and total space of the volume holding `path`.
struct statvfs {
  unsigned long long f_bsize = 1, f_frsize = 1, f_blocks = 0, f_bfree = 0, f_bavail = 0;
};
inline int statvfs(const char* path, struct statvfs* out) {
  ULARGE_INTEGER avail, total, freeBytes;
  if (!GetDiskFreeSpaceExW(iwn_wide(path).c_str(), &avail, &total, &freeBytes)) return -1;
  out->f_bsize = out->f_frsize = 1;
  out->f_blocks = total.QuadPart;
  out->f_bfree = freeBytes.QuadPart;
  out->f_bavail = avail.QuadPart;
  return 0;
}

// opendir/readdir/closedir over FindFirstFile.
struct dirent {
  char d_name[3 * MAX_PATH];  // UTF-8
};
struct DIR {
  HANDLE find = INVALID_HANDLE_VALUE;
  WIN32_FIND_DATAW data{};
  bool first = true;
  dirent entry{};
};
inline DIR* opendir(const char* path) {
  DIR* d = new DIR();
  d->find = FindFirstFileW(iwn_wide((std::string(path) + "\\*").c_str()).c_str(), &d->data);
  if (d->find == INVALID_HANDLE_VALUE) {
    delete d;
    return nullptr;
  }
  return d;
}
inline dirent* readdir(DIR* d) {
  if (!d->first && !FindNextFileW(d->find, &d->data)) return nullptr;
  d->first = false;
  strncpy_s(d->entry.d_name, iwn_utf8(d->data.cFileName).c_str(), _TRUNCATE);
  return &d->entry;
}
inline int closedir(DIR* d) {
  if (d->find != INVALID_HANDLE_VALUE) FindClose(d->find);
  delete d;
  return 0;
}

#endif  // _WIN32

#if defined(_WIN32) || defined(__APPLE__)
// Windows has no POSIX semaphores, and macOS no unnamed ones (sem_init fails with ENOSYS) and no sem_timedwait: a
// counting semaphore over a mutex and a condition variable, under the sem_* names the modules use (on macOS as
// macros, so they never meet the system's declarations).
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <ctime>
#include <mutex>
#if defined(__APPLE__)
#define sem_t iwn_sem_t
#define sem_init iwn_sem_init
#define sem_post iwn_sem_post
#define sem_wait iwn_sem_wait
#define sem_trywait iwn_sem_trywait
#define sem_timedwait iwn_sem_timedwait
#endif

// Counting semaphore with the sem_* calls the modules use (sem_timedwait takes an absolute CLOCK_REALTIME time).
struct sem_t {
  std::mutex mu;
  std::condition_variable cv;
  unsigned count = 0;
};
inline int sem_init(sem_t* s, int, unsigned value) {
  s->count = value;
  return 0;
}
inline int sem_post(sem_t* s) {
  {
    std::lock_guard<std::mutex> lock(s->mu);
    ++s->count;
  }
  s->cv.notify_one();
  return 0;
}
inline int sem_wait(sem_t* s) {
  std::unique_lock<std::mutex> lock(s->mu);
  s->cv.wait(lock, [s] { return s->count > 0; });
  --s->count;
  return 0;
}
inline int sem_trywait(sem_t* s) {
  std::lock_guard<std::mutex> lock(s->mu);
  if (s->count == 0) {
    errno = EAGAIN;
    return -1;
  }
  --s->count;
  return 0;
}
inline int sem_timedwait(sem_t* s, const struct timespec* abs) {
  const auto deadline = std::chrono::system_clock::time_point(
      std::chrono::duration_cast<std::chrono::system_clock::duration>(std::chrono::seconds(abs->tv_sec) +
                                                                      std::chrono::nanoseconds(abs->tv_nsec)));
  std::unique_lock<std::mutex> lock(s->mu);
  if (!s->cv.wait_until(lock, deadline, [s] { return s->count > 0; })) {
    errno = ETIMEDOUT;
    return -1;
  }
  --s->count;
  return 0;
}
#endif  // _WIN32 || __APPLE__
