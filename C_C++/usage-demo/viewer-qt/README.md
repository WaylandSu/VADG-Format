# VADG Qt 查看器 / 转码器

跨平台（Windows / Linux / macOS）的 VADG 图像查看与转码工具，功能与同级的 Win32 版 `../viewer/` 对齐：可选择图片、设置颜色模型与两层编码参数、预览调色盘、生成预览并保存 `.vadg`，也可直接打开已有的 `.vadg` 查看和再次转码。

## 为什么 codec 可以直接在 Qt 下编译

`../../codec-lib/` 是标准 C++17 实现，对外只有 C ABI（`vadg_codec.h`）：

- 没有 MFC / ATL / GDI+ 依赖；公共头和 `vadg_port.h` 只使用标准 C 头。
- 因此 Qt 工程可以直接把 codec 的三个 `.cpp` 静态链接进可执行文件，无需先生成 DLL/SO，也不需要在运行时搜索 `vadg.dll`。

## 构建

需要 CMake ≥ 3.16、C++17 编译器，以及 Qt 5.15+ 或 Qt 6 的 Widgets 模块。

```bash
cmake -S C_C++/usage-demo/viewer-qt -B build-viewer-qt
cmake --build build-viewer-qt
# Windows: build-viewer-qt\vadg-viewer-qt.exe
# Linux/macOS: build-viewer-qt/vadg-viewer-qt
```

如果 Qt 安装在非标准位置，可追加 `-DCMAKE_PREFIX_PATH=<Qt 安装目录>`。

## 功能对照

| 功能 | VC 版 | Qt 版 |
| --- | --- | --- |
| 选择图片并读取路径 | 是 | 是 |
| 颜色模型 非索引色 / 索引色 | 是 | 是 |
| RGB 层：位深 / 算法 / 调色盘方式 | 是 | 是 |
| Alpha 层：位深 / 算法 / 调色盘方式 | 是 | 是 |
| 包含 Alpha（bit1）/ 联合 RGBA 盘（bit5）互斥开关 | 是 | 是 |
| 联合盘：上限 N / 半透明保留数 / 选色方法 / 压缩方案 | 是 | 是 |
| 调色盘预览（RGB 彩色 / Alpha 灰度 / 联合 RGBA 棋盘格 + 半透明红框） | 是 | 是 |
| 参数变化即时重建调色盘与压缩预览 | 是 | 是 |
| 生成预览（解码回显） | 是 | 是 |
| 保存 `.vadg` | 是 | 是 |
| 打开已有 `.vadg` 查看 / 再转码 | — | 是（附加） |

参数约束与 VC 版一致：S8 可用于 INDEXED 的 alpha 层、独立 RGB 索引颜色层与联合盘颜色层（非索引色模式禁用）；扫描线滤波由编码端按方案自动决定（当前方案均使用 None）；界面不再提供滤波选项。非索引色模式下颜色与 alpha 位深均可选 1–16，0 表示移除 alpha 层。

调色盘方式同样支持 Adaptive（中位切分）、Selective（频率优先）、Perceptual（感知加权）与 Dither（Floyd-Steinberg 抖动），量化逻辑与 VC 版共用同一套规则。
