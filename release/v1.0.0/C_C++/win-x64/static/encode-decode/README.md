# win-x64 / static / encode-decode

本变体已提供预编译二进制（MinGW-w64 GCC 16.2，Release，x64，仅依赖系统 KERNEL32.dll 与 msvcrt.dll）。

## 文件

- `vadg_codec.h`
- `vadg_static.lib`

## 使用要点

- 静态库：调用方编译时定义 `VADG_STATIC`，无需分发 DLL。
- 全部产物已通过 `vadg_test` 往返自测（42 项检查，0 失败），并用独立链接程序验证 encode→decode 像素 diff=0。

## 重新构建

```bash
cmake -S C_C++/codec-lib -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DVADG_DECODE_ONLY=OFF -DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++.exe
cmake --build build
```
