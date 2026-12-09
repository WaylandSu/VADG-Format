#ifndef VADG_PORT_H
#define VADG_PORT_H

/* Lightweight STL replacement to eliminate libc++ from the codec DLL.
 *
 * Vec<T> implements the subset of std::vector used by the codec. It uses
 * malloc/free with placement-new so that non-POD elements (nested Vec, Str)
 * are constructed and destructed correctly. Str is a fixed-capacity string
 * sufficient for error/short messages.
 *
 * Header-only; no libc++ runtime is linked.
 */

#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <stddef.h>

/* Placement new operator, declared locally so that no <new> header (which
 * would pull in libc++) is needed. These declarations are compatible with
 * the standard placement-new signatures and do not conflict when <new> is
 * also included by translation units that still use libc++. */
inline void* operator new(size_t, void* p) { return p; }
inline void operator delete(void*, void*) {}

namespace vadg {
namespace port {

/* ---------------- Vec<T> ---------------- */
template <class T>
class Vec {
public:
    T* d;
    size_t n;
    size_t cap;

    Vec() : d(0), n(0), cap(0) {}
    explicit Vec(size_t count) : d(0), n(0), cap(0) { resize(count); }
    Vec(size_t count, const T& value) : d(0), n(0), cap(0) {
        reserve(count);
        for (size_t i = 0; i < count; ++i) { new (d + i) T(value); ++n; }
    }
    Vec(const T* first, const T* last) : d(0), n(0), cap(0) {
        reserve(size_t(last - first));
        for (const T* p = first; p < last; ++p) { new (d + n) T(*p); ++n; }
    }
    Vec(const Vec& o) : d(0), n(0), cap(0) {
        reserve(o.n);
        for (size_t i = 0; i < o.n; ++i) { new (d + n) T(o.d[i]); ++n; }
    }
    ~Vec() { clear(); free(d); }

    Vec& operator=(const Vec& o) {
        if (this == &o) return *this;
        clear();
        reserve(o.n);
        for (size_t i = 0; i < o.n; ++i) { new (d + n) T(o.d[i]); ++n; }
        return *this;
    }

    void reserve(size_t c) {
        if (c <= cap) return;
        size_t nc = cap ? cap : 8;
        while (nc < c) { if (nc > (size_t)-1 / 2) { nc = c; break; } nc *= 2; }
        T* p = (T*)malloc(nc * sizeof(T));
        if (!p) return;
        for (size_t i = 0; i < n; ++i) {
            new (p + i) T(d[i]);
            d[i].~T();
        }
        free(d);
        d = p; cap = nc;
    }

    void push_back(const T& v) {
        if (n >= cap) reserve(n + 1);
        if (n < cap) { new (d + n) T(v); ++n; }
    }

    void appendRaw(const T* p, size_t k) {
        if (!k || !p) return;
        if (n + k > cap) reserve(n + k);
        if (n + k <= cap) {
            for (size_t i = 0; i < k; ++i) { new (d + n + i) T(p[i]); }
            n += k;
        }
    }

    void insert(T* where, const T* first, const T* last) {
        (void)where; /* codec only appends at end */
        appendRaw(first, size_t(last - first));
    }
    void insert(T* where, size_t cnt, const T& v) {
        (void)where;
        for (size_t i = 0; i < cnt; ++i) push_back(v);
    }

    void assign(size_t count, const T& value) {
        clear();
        reserve(count);
        for (size_t i = 0; i < count; ++i) { new (d + n) T(value); ++n; }
    }
    void assign(const T* first, const T* last) {
        clear(); appendRaw(first, size_t(last - first));
    }
    void assign(const Vec& o) {
        if (this == &o) return;
        clear(); reserve(o.n);
        for (size_t i = 0; i < o.n; ++i) { new (d + n) T(o.d[i]); ++n; }
    }

    void resize(size_t count) {
        if (count < n) { for (size_t i = count; i < n; ++i) d[i].~T(); n = count; return; }
        if (count > cap) reserve(count);
        if (count <= cap) {
            for (size_t i = n; i < count; ++i) { new (d + i) T(); }
            n = count;
        }
    }

    void clear() { for (size_t i = 0; i < n; ++i) d[i].~T(); n = 0; }
    bool empty() const { return n == 0; }
    size_t size() const { return n; }
    T* data() { return d; }
    const T* data() const { return d; }
    T& operator[](size_t i) { return d[i]; }
    const T& operator[](size_t i) const { return d[i]; }
    T& back() { return d[n - 1]; }
    const T& back() const { return d[n - 1]; }
    void pop_back() { if (n) { --n; d[n].~T(); } }
    T* begin() { return d; }
    T* end() { return d + n; }
    const T* begin() const { return d; }
    const T* end() const { return d + n; }
};

/* ---------------- Str ---------------- */
#define VADG_STR_CAP 512
class Str {
public:
    char s[VADG_STR_CAP];

    Str() { s[0] = 0; }
    Str(const char* p) { set(p); }
    Str(const char* p, size_t nlen) {
        size_t k = nlen < VADG_STR_CAP - 1 ? nlen : VADG_STR_CAP - 1;
        memcpy(s, p, k); s[k] = 0;
    }
    Str(const Str& o) { set(o.s); }
    ~Str() {}
    Str& operator=(const char* p) { set(p); return *this; }
    Str& operator=(const Str& o) { set(o.s); return *this; }

    void set(const char* p) {
        if (!p) { s[0] = 0; return; }
        size_t i = 0;
        while (p[i] && i + 1 < VADG_STR_CAP) { s[i] = p[i]; ++i; }
        s[i] = 0;
    }
    void append(const char* p) {
        if (!p) return;
        size_t len = strlen(s);
        size_t i = 0;
        while (p[i] && len + i + 1 < VADG_STR_CAP) { s[len + i] = p[i]; ++i; }
        s[len + i] = 0;
    }
    void append(char c) {
        size_t len = strlen(s);
        if (len + 2 < VADG_STR_CAP) { s[len] = c; s[len + 1] = 0; }
    }
    const char* c_str() const { return s; }
    size_t size() const { return strlen(s); }
    bool empty() const { return s[0] == 0; }
    const char* data() const { return s; }
};

static inline Str operator+(const Str& a, const char* b) {
    Str r(a); r.append(b); return r;
}
static inline Str operator+(const Str& a, const Str& b) {
    Str r(a); r.append(b.s); return r;
}
static inline Str operator+(const char* a, const Str& b) {
    Str r(a); r.append(b.s); return r;
}

/* ---------------- misc ---------------- */
template <class T> static inline T pmin(T a, T b) { return a < b ? a : b; }
template <class T> static inline T pmax(T a, T b) { return a > b ? a : b; }

} /* namespace port */
} /* namespace vadg */

#endif /* VADG_PORT_H */
