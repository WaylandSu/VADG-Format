# v1.1.0 构建矩阵（Rev.27 紧凑层布局）

> 本目录为 v1.1.0 发布产物：编码端写 `version_minor=1` 紧凑 LayerData，解码端兼容 v1.0 传统布局（含旧 52 字节头）。旧版 `release/v1.0.0/` 保留作兼容对照。源码侧 C++ 54 项检查、JavaScript 68/68 测试全部通过；x64 DLL 另经独立程序验证 v1.1 往返逐字节一致并能解码真实 v1.0 文件。

共 10 个发布单元（8 个 C++ + 2 个 JS），另有 2 个预编译 Win32 viewer（随附对应架构 `vadg.dll`）与 1 个 JavaScript viewer 页面。

| # | 端 | 架构 | 链接 | 版本 | 文件名 | 编译器 |
| - | -- | ---- | ---- | ---- | ------ | ------ |
| 1 | C++ | win-x64 | dynamic | decode-only | `vadg_decode.dll`, `vadg_decode.lib`, `vadg_decode.def` | MinGW-w64 GCC 16.2 |
| 2 | C++ | win-x64 | dynamic | encode-decode | `vadg.dll`, `vadg.lib`, `vadg.def` | MinGW-w64 GCC 16.2 |
| 3 | C++ | win-x64 | static | decode-only | `vadg_decode_static.lib` | MinGW-w64 GCC 16.2 |
| 4 | C++ | win-x64 | static | encode-decode | `vadg_static.lib` | MinGW-w64 GCC 16.2 |
| 5 | C++ | win-x86 | dynamic | decode-only | `vadg_decode.dll`, `vadg_decode.lib`, `vadg_decode.def` | MinGW-w64 GCC 16.2 |
| 6 | C++ | win-x86 | dynamic | encode-decode | `vadg.dll`, `vadg.lib`, `vadg.def` | MinGW-w64 GCC 16.2 |
| 7 | C++ | win-x86 | static | decode-only | `vadg_decode_static.lib` | MinGW-w64 GCC 16.2 |
| 8 | C++ | win-x86 | static | encode-decode | `vadg_static.lib` | MinGW-w64 GCC 16.2 |
| 9 | JS | — | — | decode-only | `vadg-decode.min.js` | esbuild IIFE |
| 10 | JS | — | — | encode-decode | `vadg-all.min.js` | esbuild IIFE |
| 附 1 | C++ viewer | win-x64 | dynamic | — | `vadg_viewer.exe` + `vadg.dll` | MinGW-w64 GCC 16.2 |
| 附 2 | C++ viewer | win-x86 | dynamic | — | `vadg_viewer.exe` + `vadg.dll` | MinGW-w64 GCC 16.2 |
| 附 3 | JS viewer | — | — | — | `viewer.html`, `viewer.bundle.js` | esbuild IIFE |

## 体积对照（字节，括号内为相对 v1.0.0 的变化）

| 变体 | v1.0.0 | v1.1.0 | 变化 |
| --- | ---: | ---: | ---: |
| x64 dynamic decode-only | 76,800 | 66,560 | -13.3% |
| x64 dynamic encode-decode | 100,864 | 94,208 | -6.6% |
| x86 dynamic decode-only | 72,192 | 63,488 | -12.1% |
| x86 dynamic encode-decode | 98,816 | 92,672 | -6.2% |
| x64 static decode-only | 121,396 | 85,658 | -29.4% |
| x64 static encode-decode | 180,134 | 152,822 | -15.2% |
| x86 static decode-only | 78,840 | 56,594 | -28.2% |
| x86 static encode-decode | 120,984 | 104,724 | -13.4% |
| JS decode-only | 19,842 | 18,937 | -4.6% |
| JS encode-decode | 54,726 | 51,654 | -5.6% |
| JS viewer bundle | 154,038 | 148,206 | -3.8% |

收益主要来自：移除已退役的 RLE/Huffman 实现与注册表、v1.1 官方方案不再写 Stage 描述符与 `compression_ratio`、滤波 0 走 memcpy、不再写全零 `cspc` 块。

## 可选裁剪开关（CMake）

默认全部开启；关闭可进一步减小二进制，但相应能力不可用：

| 开关 | 关闭后影响 |
| ---- | ---- |
| `-DVADG_ENABLE_AUTO=OFF` | 不编译 `encodeVadgAuto` 一键编码 |
| `-DVADG_ENABLE_JOINT=OFF` | 不编译联合 RGBA 调色盘路径 |
| `-DVADG_ENABLE_FILTERS=OFF` | 仅支持 `filter_method=0`（参考编码器本来就用 0） |
| `-DVADG_DECODE_ONLY=ON` | 只保留解码 API（导出 6 个符号） |

`VADG_SIZE_OPT=ON`（默认）启用 `-Os`、段级裁剪、`-fno-exceptions -fno-rtti` 与 strip。DLL 只依赖 `KERNEL32.dll` 与 `msvcrt.dll`；完整版导出 11 个 API，仅解码版 6 个。`vadgLibraryVersion()` 返回 `0x010100`。

## 本地复现

```bash
export PATH="/c/Users/suwei/AppData/Local/cui-toolchain/w64devkit/bin:$PATH"
cmake -S C_C++/codec-lib -B build-x64 -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++.exe
cmake --build build-x64 && (cd build-x64 && ctest --output-on-failure)
cmake -S C_C++/codec-lib -B build-x64-decode -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DVADG_DECODE_ONLY=ON -DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++.exe
cmake --build build-x64-decode
npm --prefix JavaScript/usage-demo run build
npm --prefix JavaScript/usage-demo test
```
