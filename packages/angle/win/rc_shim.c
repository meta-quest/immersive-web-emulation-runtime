/* rc.exe stand-in for Chromium's build/toolchain/win/rc/rc.py where its hermetic rc.exe (a storage.googleapis.com download) is
   unavailable (win/build-interim.ps1): reads the preprocessed resource script from stdin and compiles it with llvm-rc,
   which sits next to this exe. Flags: /fo<out>, /utf-8, /cd<dir>, /showIncludes, -I<dir> or /I<dir>. */
#define _CRT_SECURE_NO_WARNINGS
#include <io.h>
#include <fcntl.h>
#include <process.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <windows.h>
int main(int argc, char **argv) {
  char self[MAX_PATH], llvmrc[MAX_PATH], in[MAX_PATH + 16] = "";
  GetModuleFileNameA(NULL, self, MAX_PATH);
  strcpy(llvmrc, self);
  char *slash = strrchr(llvmrc, '\\');
  strcpy(slash ? slash + 1 : llvmrc, "llvm-rc.exe");
  const char *args[512];
  int n = 0;
  static char bufs[512][MAX_PATH + 8];
  args[n++] = llvmrc;
  args[n++] = "/no-preprocess";
  const char *out = NULL;
  for (int i = 1; i < argc && n < 500; i++) {
    const char *a = argv[i];
    if (!_strnicmp(a, "/fo", 3)) { out = a + 3; }
    else if (!_stricmp(a, "/utf-8")) { args[n++] = "/C"; args[n++] = "65001"; }
    else if (!_strnicmp(a, "/cd", 3) || !_strnicmp(a, "-I", 2) || !_strnicmp(a, "/I", 2)) {
      args[n++] = "/I"; snprintf(bufs[n], sizeof bufs[n], "%s", a + (a[1] == 'c' || a[1] == 'C' ? 3 : 2)); args[n] = bufs[n]; n++;
    }
    /* /showIncludes: nothing to report (rc.py adds its own deps) */
  }
  if (!out) { fprintf(stderr, "rc_shim: no /fo\n"); return 2; }
  snprintf(in, sizeof in, "%s.shim.rc", out);
  FILE *f = fopen(in, "wb");
  if (!f) { perror(in); return 2; }
  char buf[65536]; size_t k;
  _setmode(_fileno(stdin), _O_BINARY);
  while ((k = fread(buf, 1, sizeof buf, stdin)) > 0) fwrite(buf, 1, k, f);
  fclose(f);
  args[n++] = "/FO"; args[n++] = out; args[n++] = in; args[n] = NULL;
  /* _spawnv does not quote: quote arguments with spaces */
  for (int i = 0; i < n; i++) if (strchr(args[i], ' ')) { char *q = malloc(strlen(args[i]) + 3); sprintf(q, "\"%s\"", args[i]); args[i] = q; }
  intptr_t rc = _spawnv(_P_WAIT, llvmrc, args);
  remove(in);
  return (int)rc;
}
