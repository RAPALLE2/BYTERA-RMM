/* launcher.c - start file of "BYTERA RMM.app": runs the client with the Python inside the app.
 *
 * It loads Python into its OWN process instead of starting a second program. Only then does macOS count the
 * window, the Dock icon, permissions and bytera-rmm:// links as belonging to the app.
 *
 * The finished launcher-arm64 and launcher-x64 lie next to this file. Build them again (any system, pip install ziglang):
 *   python3 -m ziglang cc -target aarch64-macos.11.0 -Os -s -o launcher-arm64 launcher.c
 *   python3 -m ziglang cc -target x86_64-macos.11.0  -Os -s -o launcher-x64   launcher.c
 */
#include <dlfcn.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#define LIB "libpython3.12.dylib"
#else
#define LIB "libpython3.12.so.1.0"          /* only to test this file on Linux */
#endif

static void set(const char *name, const char *dir, const char *rest) {
    char b[PATH_MAX * 2];
    snprintf(b, sizeof b, "%s%s", dir, rest);
    setenv(name, b, 1);
}

int main(int argc, char **argv) {
    char raw[PATH_MAX], exe[PATH_MAX], res[PATH_MAX], lib[PATH_MAX * 2], app[PATH_MAX * 2];
#ifdef __APPLE__
    uint32_t n = sizeof raw;
    if (_NSGetExecutablePath(raw, &n) != 0) return 70;
#else
    ssize_t n = readlink("/proc/self/exe", raw, sizeof raw - 1);
    if (n < 0) return 70;
    raw[n] = 0;
#endif
    if (!realpath(raw, exe)) return 70;
    strcpy(res, exe);                                              /* .../Contents/MacOS/BYTERA RMM -> .../Contents/Resources */
    for (int i = 0; i < 2; i++) { char *s = strrchr(res, '/'); if (!s) return 70; *s = 0; }
    if (strlen(res) + 12 >= sizeof res) return 70;
    strcat(res, "/Resources");

    unsetenv("PYTHONPATH");
    unsetenv("PYTHONSTARTUP");
    unsetenv("PYTHONINSPECT");
    set("PYTHONHOME", res, "/python");                             /* boot.py removes it again for child processes */
    set("TCL_LIBRARY", res, "/python/lib/tcl9.0");
    set("TK_LIBRARY", res, "/python/lib/tk9.0");
    setenv("BYTERA_APP_EXE", exe, 1);

    snprintf(lib, sizeof lib, "%s/python/lib/%s", res, LIB);
    snprintf(app, sizeof app, "%s/app/boot.py", res);
    void *h = dlopen(lib, RTLD_NOW | RTLD_GLOBAL);                 /* global: the compiled packages look for Python's functions */
    int (*run)(int, char **) = h ? (int (*)(int, char **))dlsym(h, "Py_BytesMain") : 0;
    if (!run) { fprintf(stderr, "BYTERA RMM: %s\n", dlerror()); return 71; }

    char **a = calloc((size_t)argc + 4, sizeof *a);
    int c = 0;
    a[c++] = exe;
    a[c++] = "-B";                                                 /* never write into the signed app */
    a[c++] = "-s";
    a[c++] = app;
    for (int i = 1; i < argc; i++)
        if (strncmp(argv[i], "-psn_", 5) != 0) a[c++] = argv[i];   /* old macOS versions add a process number */
    return run(c, a);
}
