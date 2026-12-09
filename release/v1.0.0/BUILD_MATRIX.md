# v1.0.0 构建矩阵

> **Rev.24 提示**：源码已支持 `flags.bit5` 联合 RGBA 调色盘，JS 打包产物与 viewer bundle 已重新生成。下方列出的预编译 Windows DLL / 静态库 / viewer exe 仍是 Rev.23 版本的二进制，**需在本机工具链可用时重新构建**才能读写联合盘文件；源码与测试已通过（JS 51/51，C++ 54 项检查）。

共 10 个发布单元（8 个 C++ + 2 个 JS），**全部已提供**；另附 2 个预编译 Win32 viewer（x64 / x86，随附对应 `vadg.dll`）和 1 个 JavaScript viewer 页面（`viewer.html` + `viewer.bundle.js`）。

| # | 端 | 架构 | 链接 | 版本 | CMake 开关 / 目标 | 文件名 | 编译器 |
| - | -- | ---- | ---- | ---- | ----------------- | ------ | ------ |
| 1 | C++ | win-x64 | dynamic | decode-only | `-DVADG_DECODE_ONLY=ON` · `vadg` | `vadg_decode.dll`, `vadg_decode.lib`, `vadg_decode.def` | MinGW-w64 GCC 16.2 |
| 2 | C++ | win-x64 | dynamic | encode-decode | `-DVADG_DECODE_ONLY=OFF` · `vadg` | `vadg.dll`, `vadg.lib`, `vadg.def` | MinGW-w64 GCC 16.2 |
| 3 | C++ | win-x64 | static | decode-only | `-DVADG_DECODE_ONLY=ON` · `vadg_static` | `vadg_decode_static.lib` | MinGW-w64 GCC 16.2 |
| 4 | C++ | win-x64 | static | encode-decode | `-DVADG_DECODE_ONLY=OFF` · `vadg_static` | `vadg_static.lib` | MinGW-w64 GCC 16.2 |
| 5 | C++ | win-x86 | dynamic | decode-only | `-DVADG_DECODE_ONLY=ON` · `vadg` | `vadg_decode.dll`, `vadg_decode.lib`, `vadg_decode.def` | MinGW-w64 GCC 16.2 |
| 6 | C++ | win-x86 | dynamic | encode-decode | `-DVADG_DECODE_ONLY=OFF` · `vadg` | `vadg.dll`, `vadg.lib`, `vadg.def` | MinGW-w64 GCC 16.2 |
| 7 | C++ | win-x86 | static | decode-only | `-DVADG_DECODE_ONLY=ON` · `vadg_static` | `vadg_decode_static.lib` | MinGW-w64 GCC 16.2 |
| 8 | C++ | win-x86 | static | encode-decode | `-DVADG_DECODE_ONLY=OFF` · `vadg_static` | `vadg_static.lib` | MinGW-w64 GCC 16.2 |
| 9 | JS | — | — | decode-only | `npm run build:decode` | `vadg-decode.min.js` | esbuild IIFE |
| 10 | JS | — | — | encode-decode | `npm run build:all` | `vadg-all.min.js` | esbuild IIFE |
| 附 1 | C++ viewer | win-x64 | dynamic | — | MinGW `-mwindows` | `vadg_viewer.exe` + `vadg.dll` | MinGW-w64 GCC 16.2 |
| 附 2 | C++ viewer | win-x86 | dynamic | — | MinGW `-mwindows` | `vadg_viewer.exe` + `vadg.dll` | MinGW-w64 GCC 16.2 |
| 附 3 | JS viewer | — | — | — | `npm run build:viewer` | `viewer.html`, `viewer.bundle.js` | esbuild IIFE |

## 验证结果

- 每个 C++ 变体均通过 `vadg_test` 往返自测（42 项检查，0 失败；x86 在无法直接运行 32 位 exe 的 shell 中改用 PowerShell 直接执行验证）；`VADG_DECODE_ONLY` 只作用于库目标，测试程序始终完整编译。
- 4 个动态变体与 2 个静态完整变体另用独立链接程序验证 encode→decode 像素 diff=0；仅解码变体验证链接编码 API 会报 `undefined reference`（确认编码 API 已剔除）。
- 全部 DLL 仅依赖 `KERNEL32.dll` 与 `msvcrt.dll`；导出符号：完整版 11 个 API（新增 `vadgExtractColorPalette` / `vadgExtractAlphaPalette` 供 viewer 预览实际调色盘，以及 `encodeVadgAuto` 一键自动编码），仅解码版 6 个。
- **Viewer 加载回填**：Win32 / Qt / JavaScript 三个查看器打开 `.vadg` 后，都会把文件头中的颜色模型、两层次深与压缩方案回填到界面下拉框；非索引色模式位深现支持 1–16（此前 C++ 界面固定 8）。
- **两端输出逐字节一致**：C++ DLL 与 JS 编码器现已统一调色盘提取（采样、中位切分、感知/选择性/抖动、Morton 局部性排序）、alpha 调色盘、调色盘项格式、RLE 字面量合并、图层 `ratio` 计算、`cspc` 辅助块。11 组对照（INDEXED 4 种调色盘方法、中位切分、低 alpha 位深、12 bit、非索引色模式 S4）全部字节相同。C++ 侧通过 `VadgEncodeParams.reserved[0/1]` 传入调色盘方法（两个 viewer 均已设置）。
- **自动优化接口 `encodeVadgAuto`**：只需输入解码后的 RGBA8888 字节流（C：`encodeVadgAuto(rgba, rgbaSize, w, h, out, status, result)`，可选 `VadgAutoResult` 回报所选参数；JS：`encodeVadgAuto({width,height,rgba})` / `encodeVadgAutoDetailed()`）。规则：① 全图统计不同颜色 / Alpha 级数，先将 ±2 以内的相近色聚类再取能容纳的最小位深（如 216 色 → 8 位 256 色调色盘；全不透明图去掉 Alpha 层；二值 Alpha → 1 位）；② 调色盘方法固定 ADAPTIVE；③ 逐一组合合法的颜色/Alpha 方案并实际编码，取体积最小者。两端判定逻辑逐一对应，6 组对照（纯色、二值 Alpha、216 色、Alpha 渐变、相近色聚类、多色中位切分）的 `VadgAutoResult` 字段与输出文件全部一致。三个 viewer 均新增「自动优化生成」入口。
- **体积优化**：`VADG_SIZE_OPT=ON`（默认）启用 `-Os`、段级裁剪、`-fno-exceptions -fno-rtti` 与 strip，八个 C++ 变体体积较优化前缩减 72–78%。源码无异常 / RTTI / STL 容器，功能不受影响。当前体积：

  | 变体 | 体积 |
  | --- | ---: |
  | x64 dynamic decode-only | 76,800 B |
  | x64 dynamic encode-decode | 100,864 B |
  | x86 dynamic decode-only | 72,192 B |
  | x86 dynamic encode-decode | 98,816 B |
  | x64 static decode-only | 121,396 B |
  | x64 static encode-decode | 180,134 B |
  | x86 static decode-only | 78,840 B |
  | x86 static encode-decode | 120,984 B |

## 本地复现

```bash
# MinGW-w64 路径示例（w64devkit）
export PATH="/c/Users/suwei/AppData/Local/cui-toolchain/w64devkit/bin:$PATH"

# x64 完整版（VADG_SIZE_OPT 默认 ON，无需额外参数）
cmake -S C_C++/codec-lib -B build-x64 -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++.exe
cmake --build build-x64
(cd build-x64 && ctest --output-on-failure)

# x64 仅解码版
cmake -S C_C++/codec-lib -B build-x64-decode -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DVADG_DECODE_ONLY=ON -DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++.exe
cmake --build build-x64-decode

# x86 完整版
cmake -S C_C++/codec-lib -B build-x86 -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_COMPILER=i686-w64-mingw32-g++.exe
cmake --build build-x86

# x86 仅解码版
cmake -S C_C++/codec-lib -B build-x86-decode -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DVADG_DECODE_ONLY=ON -DCMAKE_CXX_COMPILER=i686-w64-mingw32-g++.exe
cmake --build build-x86-decode

# 生成与 DLL 名匹配的导入库（MinGW 链接用）
dlltool -d vadg.def -D vadg.dll -l vadg.lib                       # x64
i686-w64-mingw32-dlltool -d vadg.def -D vadg.dll -l vadg.lib      # x86

# JS 两个版本与 viewer 页面
npm --prefix JavaScript/usage-demo run build
```

Ninja 生成器输出到构建目录根部；MSVC 多配置生成器输出到 `build/Release/`；JS 输出到 `JavaScript/codec-lib/`。
