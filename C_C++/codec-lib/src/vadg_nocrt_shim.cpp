/* Minimal runtime shim for the size-optimized decode-only DLL.
 * Only used by build-min-dll.sh; never add it to the normal CMake sources.
 * It replaces the CRT heap/string imports with tiny Win32/simple loops.
 * The script compiles this alongside the codec, then links with -nostdlib
 * and DllMain as the PE entry point so no CRT startup / UCRT is pulled in. */
#include <stddef.h>

extern "C" void* __stdcall GetProcessHeap(void);
extern "C" void* __stdcall HeapAlloc(void* heap, unsigned long flags, size_t bytes);
extern "C" int __stdcall HeapFree(void* heap, unsigned long flags, void* ptr);

extern "C" void* malloc(size_t size) {
    return HeapAlloc(GetProcessHeap(), 0, size ? size : 1);
}
extern "C" void free(void* ptr) {
    if (ptr) HeapFree(GetProcessHeap(), 0, ptr);
}
extern "C" void* memcpy(void* dst, const void* src, size_t n) {
    unsigned char* d = (unsigned char*)dst;
    const unsigned char* s = (const unsigned char*)src;
    for (size_t i = 0; i < n; ++i) d[i] = s[i];
    return dst;
}
extern "C" void* memmove(void* dst, const void* src, size_t n) {
    unsigned char* d = (unsigned char*)dst;
    const unsigned char* s = (const unsigned char*)src;
    if (d == s || n == 0) return dst;
    if (d < s) {
        for (size_t i = 0; i < n; ++i) d[i] = s[i];
    } else {
        for (size_t i = n; i-- > 0;) d[i] = s[i];
    }
    return dst;
}
extern "C" void* memset(void* dst, int c, size_t n) {
    unsigned char* d = (unsigned char*)dst;
    unsigned char v = (unsigned char)c;
    for (size_t i = 0; i < n; ++i) d[i] = v;
    return dst;
}
extern "C" int memcmp(const void* a, const void* b, size_t n) {
    const unsigned char* x = (const unsigned char*)a;
    const unsigned char* y = (const unsigned char*)b;
    for (size_t i = 0; i < n; ++i) {
        if (x[i] != y[i]) return int(x[i]) - int(y[i]);
    }
    return 0;
}
extern "C" size_t strlen(const char* s) {
    size_t n = 0;
    while (s[n]) ++n;
    return n;
}
extern "C" int __stdcall DllMain(void*, unsigned long, void*) { return 1; }
