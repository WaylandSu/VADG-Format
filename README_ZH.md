# VADG Format — Variable Alpha Depth Graphic

> 面向 UI 界面资产的开放栅格图像格式：颜色索引位深与 alpha 位深均可按素材实际需要取值（0–16bit）；默认双层独立压缩，也可选用带 alpha 的联合 RGBA 调色盘进一步压小。在颜色数少、低位深场景下，比 PNG / JPEG / WebP 更省体积，且不牺牲像素精度。

[English](README.md)

![spec version](https://img.shields.io/badge/spec-v1.1--Draft-blue) ![status](https://img.shields.io/badge/status-Draft-orange) ![extension](https://img.shields.io/badge/.vadg-image%2Fvnd.vadg-green)

- **格式名称**：VADG（Variable Alpha Depth Graphic）
- **文件扩展名**：`.vadg`；**魔数**：`A5 56 41 44 47 0D 0A 1A 0A`
- **MIME 类型**：`image/vnd.vadg`（兼容环境可用 `image/x-vadg`）
- **当前规范**：`VADG_格式规格说明书_v1.0.md`（草案，正文已更新至 **v1.1 / Rev.27**：紧凑布局 + S8 覆盖独立 RGB 索引层 + 删除 S4/CTX_ARITH）
- **建议仓库名**：`vadg-image-format`（GitHub 上含 `vadg` 的仓库逾百个且有同名者，故加后缀区分；格式名与所有 API / 魔数不变）

---

## 目录

- [为什么是 VADG](#为什么是-vadg)
  - [实测对比](#实测绿色图标三格式对比6464)
  - [适用场景](#适用场景)
- [格式概览](#格式概览)
- [压缩方案与选型](#压缩方案与选型)
- [仓库结构与构建](#仓库结构与构建)
- [编解码器使用](#编解码器使用)
- [版本与兼容性策略](#版本与兼容性策略)
- [实现安全须知](#实现安全须知)
- [解码器一致性等级](#解码器一致性等级)
- [参与贡献](#参与贡献)
- [术语速查](#术语速查)
- [规范引用与许可证](#规范引用与许可证)

---

## 为什么是 VADG

LOGO、UI 图标、按钮、贴图、精灵图有一组固定特征：一套主题往往只有十几到几十种颜色（图标常落在 4–32 色）；alpha 绝大多数像素要么全透明、要么全不透明，只有圆角、描边、投影与抗锯齿边缘那一圈需要中间过渡值。这让"按实际内容降低位深"成为最有效的瘦身手段：颜色索引压到 2–5bit、alpha 压到 1–4bit，体积成倍下降，而肉眼几乎看不出差别。

传统格式没有给这个自由度：

| 传统格式 | 在 UI 素材上的问题 |
| --- | --- |
| **PNG-32 / PNG-24** | alpha 固定 8bit，即使只需二值遮罩也要为每像素付满 8bit。 |
| **PNG-8（调色盘）** | 透明度绑定在调色盘项上（`tRNS` 每项一个 alpha），"同色不同透明度"无法表达；抗锯齿边缘被强行归到全透明/全不透明两档，出现锯齿与白边（halo）。 |
| **WebP（无损 VP8L）** | 颜色与 alpha 仍按固定 8bit 组织；对大面积纯色、色数极少的 UI 素材，体积通常压不到 PNG-8 的水平。 |
| **WebP / JPEG（有损）** | 8×8 块 DCT 与量化会改变像素：按钮色值漂离设计值、1px 描边粗细不匀、圆角发虚；UI 的几何与色值本身就是设计表达，不适合被"看起来差不多"地近似。 |

VADG 把"省体积"与"改像素"彻底分开：

- **位深交给编码者**：`color_depth` 与 `alpha_depth` 各取 0–16bit。4 色图标用 2bit 颜色索引 + 4bit alpha，单像素仅 6bit，边缘仍保留可辨的半透明过渡。
- **两层独立压缩**：INDEXED 下 RGB 索引层与 alpha 索引层均可用 `S8`（位平面 + 邻域上下文），按索引矩阵的空间相关性压缩，无损。
- **联合 RGBA 调色盘（可选）**："少数颜色 × 少数 alpha 级"的素材改用一张带 A 的稀疏盘（`flags.bit5`），在内存中与双层方案比较体积后自动选更小的；解码像素逐字节一致。
- **像素级精确**：输出色值与 CSS / 主题设计值完全一致，没有滤波造成的颜色漂移；适合自动化视觉回归与 1x/2x/3x 多倍图导出。

> 上表对传统格式的描述是对其公开编码方式的定性说明，用于解释设计动机，不构成基准测试结论；实际选型请以目标素材集上的实测体积与质量为准。

一句话概括：**精度应当按需分配，而不是由格式代答。** VADG 的目标不是通吃所有图像，而是在 UI 界面图与图标这个专一领域，把"位深、表示模型、压缩策略"这三个原本被格式写死的自由度还给使用方，同时保留 PNG 那套久经验证的块结构与错误处理纪律。

### 实测：绿色图标三格式对比（64×64）

![绿色图标 VADG / PNG-8 / WebP 三格式对比](docs/images/green-icon-comparison.png)

以绿色圆形下载图标为样本（源图 1,416 B，57 级 alpha，边缘半透明抗锯齿），把体积处于同一量级的三档放在一行对比。图中像素放大 3 倍显示、棋盘格表示透明区域；数据取自 `JavaScript/usage-demo/format-comparison/samples.json`：

| 档位 | VADG（联合 RGBA 盘） | PNG-8（索引 + `tRNS`） | WebP（有损） |
| --- | --- | --- | --- |
| 一 | 5 色（1 半透明）· **314 B** | 2 bit · 346 B | Q10 · 634 B |
| 二 | 6 色（2 半透明）· **361 B** | 3 bit · 449 B | Q20 · 672 B |
| 三 | 7 色（3 半透明）· **386 B** | 4 bit · 638 B | Q30 · 710 B |

**画质结论**：

- **VADG**：三档体积均最小，同时**保留边缘抗锯齿过渡**——联合盘每项自带 RGBA，半透明槽越多过渡越平滑；**无色差、无几何变形**，解码像素与源图逐字节一致。
- **PNG-8**：体积也小、**无色差**（调色盘颜色精确），但 `tRNS` 只能表达 1 bit 透明度，抗锯齿边缘被强行压成全透明/全不透明两档，**边缘锯齿明显**。
- **WebP（有损）**：同档体积反而最大，且有损变换带来**色差与色块变形**——箭头斜边、绿色边缘出现块状伪影。

三档 VADG 都小于对应的 PNG-8 与 WebP；最大档 386 B 不到 PNG-8 4 bit（638 B）的 61%、约为 WebP Q30（710 B）的 54%。可交互的完整对照（图片可点击放大）见 `JavaScript/usage-demo/format-comparison/index.html`。

> 该对比为特定样本上的实测，用于说明设计取舍；实际选型请以目标素材集上的体积与质量实测为准。

### 适用场景

VADG 专注 UI 界面图与图标，颜色数少、低位深下优势明显。在小尺寸图标领域，VADG 体积可接近 SVG——适用于没有 SVG 支持的嵌入式环境，且解码器体积远小于 SVG 解码器。它明确**不**面向照片、动画与隔行扫描——这些场景 PNG / JPEG / WebP 已有成熟生态与更优的体积/质量取舍。

- **适合**：UI 图标 / 精灵图 / 贴图（近二元 alpha + 抗锯齿）；按钮 / 卡片 / 界面装饰元素（需与设计 token 精确一致）；需精确控制调色盘的像素艺术；需"按位深预算归档"的 UI 资产（同一图输出 1/3/8/16bit alpha 多个规格）。
- **不适合**：动画 / 多帧（`flags.bit3` 预留且必须为 0）；隔行扫描（只允许 `interlace_method = 0`）；照片 / 连续色调资源；追求即插即用生态兼容的场景（尚无浏览器与主流图像库原生支持，需自带解码器）。

至于格式布局本身——签名、头字段、块顺序、调色盘项数推导——都是编解码器负责的实现细节，无需手工构造或检视；实际用法见[编解码器使用](#编解码器使用)。

---

## 格式概览

VADG 是一种**开放格式**：它规定的是"如何把一张图的组织方式自描述地写进文件"，具体怎么组织完全交给编码者。可自定义的维度彼此**正交**，任何合法组合都写进同一套文件结构，解码端读完 36 字节头即可完整推出"这张图是怎么组织的"：

| 维度 | 承载字段 | 可选取值 |
| --- | --- | --- |
| 是否为索引色模式 | `color_model` | `0x00` = 是（`INDEXED`，调色盘 + 索引）/ `0x01` = 否（`NON_INDEXED`，无调色盘） |
| 是否使用 alpha 层 | `alpha_depth` + `flags.bit1` | `0` = 无独立 alpha 层（联合盘下 alpha 来自表项 A，bit1 仍为 1）；`1–16` = 按需取位深 |
| 调色盘布局 | `flags.bit5` | `0` = 双层独立盘（默认）；`1` = 联合 RGBA 盘（仅索引色模式） |
| RGB 层位深 | `color_depth` + `color_format` | 1–16bit；索引色模式下为索引位数，非索引色模式下为每通道位数 |
| alpha 层位深 | `alpha_depth` + `alpha_format` | 1–16bit，格式可选 U8 / U16 / F16 / F32 |
| 每层压缩算法 | `color_scheme_id` / `alpha_scheme_id` | `S0`/`S8` 两层各自独立选取，或 `CUSTOM`(0xFF) 自描述 |
| 每层滤波方式 | 各层 `filter_method` | None / Sub / Up / Average / Paeth，两层可不同 |
| 层存储顺序 | `flags.bit0` | 颜色层在前 / alpha 层在前 |
| 附加元数据 | 辅助块（`chunk_id ≥ 0x80`） | 色彩空间、ICC、gamma、物理尺寸、背景色、朝向、时间、自定义 `meta`/`extd` |

因此开发者可基于 VADG 骨架派生**私有格式**：固定某些字段取值、只实现用到的方案、用 `CUSTOM` 接入自研算法、用 `extd`/`meta` 携带业务信息。辅助块对未知解码器可安全跳过，派生格式与通用解码器仍能保持基本互操作。规格公开全部字段定义与编解码流程，本身即为完整实现依据。

---

## 压缩方案与选型

文件头两个方案字段共用同一张注册表：

| ID | 名称 | Stage 流水线 | 适用模型 | 适用层 | 有损 | 解码等级 |
| --- | --- | --- | --- | --- | --- | --- |
| `0x00` | `S0` / NONE | 空（不压缩） | 两模型 | 两层 | 否 | L1 |
| `0x08` | `S8` / ALPHA_PLANE_CTX | 位平面 + 邻域上下文 | 仅 INDEXED | alpha、独立 RGB 索引颜色层、bit5=1 联合盘颜色层 | 否 | L2 |
| `0xFF` | `CUSTOM` | 由该层 `stages` 自描述 | 两模型 | 两层 | 依实际 | L3 |

`0x04`（S4）与 `0x05`（CTX_ARITH）自 Rev.27 起永久退役、不得复用。

以下是**经验性建议**（不写入文件、不构成格式要求）；UI 素材以 INDEXED 为主，实际收益以完整文件字节数实测为准：

| 组合 | 模型 | UI 场景 | 颜色层 | alpha 层 |
| --- | --- | --- | --- | --- |
| `R1` | INDEXED | 图标 / 贴图 / 精灵图（近二元 alpha + 抗锯齿边缘） | `S8`（filter 0） | `S8`（filter 0） |
| `R2` | INDEXED | 按钮 / 卡片 / 有渐变过渡的界面元素 | `S8`（filter 0） | `S8`（filter 0） |
| `R3` | INDEXED | 不透明 UI 素材 / 纯色底图 | `S8`（filter 0） | `S0`（`alpha_depth=0`） |
| `R4` | INDEXED | 极小图或需 L1 兼容 | `S0` | `S0` |

> 索引色模式与非索引色模式的分界点约为调色盘接近填满（索引位深 ≥ 8）；UI 素材色数少，索引色模式明显更优。评估总体积必须比较完整文件字节数——`compression_ratio` 是逐层字段，不反映调色盘省略带来的收益。

---

## 仓库结构与构建

仓库按语言/平台分为 C/C++ 与 JavaScript 两条线，每条线内含 `codec-lib`（可复用库）与 `usage-demo`（可运行示例/工具）。

| 路径 | 内容 |
| --- | --- |
| `README.md` | 项目概览与格式速查（英文，默认） |
| `README_ZH.md` | 本文档的中文版 |
| `C_C++/使用说明.md` / `JavaScript/使用说明.md` | 两个平台的完整上手指南（构建 / 集成 / API / 示例 / FAQ） |
| `VADG_格式规格说明书_v1.0.md` | 完整规范性文本，实现与一致性测试依据 |
| `C_C++/codec-lib/` | C++17 参考编解码器：C ABI 头文件、实现、CMake 与测试 |
| `C_C++/usage-demo/viewer-vc/` | Win32 / GDI+ 查看与生成工具（可选，依赖 GDI+） |
| `C_C++/usage-demo/viewer-qt/` | 跨平台 Qt 查看器 / 转码器，静态链接 codec |
| `C_C++/usage-demo/tools/` | 历史实验与验证程序，非核心库 |
| `JavaScript/codec-lib/` | 供引用的 JS 库：ESM 入口、算法源码、min 单文件及 API 说明 |
| `JavaScript/usage-demo/` | Node 工程：构建 / 测试脚本与代码；`viewer/` 可直接双击打开 |
| `release/v1.1.0/` | 对应 GitHub Release 的预编译附件布局 |
| `.github/workflows/release.yml` | 推送 `v*` tag 时自动构建全部变体并上传 |
| `LICENSE` | Apache License 2.0 |

### 构建参考编解码器

需要 CMake ≥ 3.16 与 C++17 编译器：

```bash
cmake -S C_C++/codec-lib -B build
cmake --build build
cd build && ctest --output-on-failure
```

产物为动态库（`vadg.dll` / `libvadg.so`）与测试程序；公开 API 见 `C_C++/codec-lib/include/vadg_codec.h`。

### 预编译发布包

`release/v1.1.0/` 按 GitHub Release 附件结构组织，每端都提供"仅解码"与"编解码完整"两个版本：

```text
release/v1.1.0/
├── C_C++/{win-x64,win-x86}/{dynamic,static}/{decode-only,encode-decode}/
└── JavaScript/{decode-only,encode-decode,viewer}/
```

- **C++**：`-DVADG_DECODE_ONLY=ON` 构建仅解码版，`vadg_static` 目标构建静态库，`vadg_test` 始终完整编译。8 个变体由 MinGW-w64 GCC 16.2 以体积优化配置（`-Os` + 段级裁剪 + 关闭异常/RTTI + strip，CMake 选项 `VADG_SIZE_OPT` 默认开启）构建，较优化前缩减 72–78%；DLL 仅依赖 `KERNEL32.dll` 与 `msvcrt.dll`，均通过往返自测与独立链接验证。
- **JavaScript**：`vadg-decode.min.js` 仅解码；`vadg-all.min.js` 同时暴露 `VADG` 与 `VADGEncoder`；`viewer/` 提供可直接双击打开的查看 / 转码页面，支持联合国 6 种工作语言（中 / 英 / 法 / 俄 / 西 / 阿），按浏览器与系统语言自动切换，也可手动下拉选择，阿拉伯语自动启用 RTL 布局。
- 详见 `release/v1.1.0/README.md` 与 `BUILD_MATRIX.md`；`SHA256SUMS.txt` 覆盖发布目录全部文件（不含校验文件自身）。

### 可选查看器

- **Win32**：在 "Developer Command Prompt for VS" 中运行 `C_C++/usage-demo/viewer/build.bat`；无 MSVC 可运行 `build_zig.bat`（需 Zig）。运行时将 `vadg.dll` 放在 `vadg_viewer.exe` 同目录。
- **Qt（跨平台）**：需 Qt 5.15+ 或 Qt 6 Widgets：

  ```bash
  cmake -S C_C++/usage-demo/viewer-qt -B build-viewer-qt
  cmake --build build-viewer-qt
  ```

---

## 编解码器使用

格式细节全部封装在库内：应用层只面对 RGBA8888 像素与完整的 `.vadg` 文件。两端都提供**自动编码器**——给它像素，它自动统计颜色 / Alpha 级数、选最小可行位深、穷举所有合法方案并比较联合 RGBA 盘候选，最终保留体积最小的文件。绝大多数情况下无需手工设置任何字段。

### C++

C ABI 见 `C_C++/codec-lib/include/vadg_codec.h`；所有调用成功返回 `VADG_OK`（0），并通过 `VadgStatusInfo` 给出诊断信息。链接静态库或动态库，并释放库返回的每个缓冲区。

```cpp
#include "vadg_codec.h"

// src: RGBA8888 像素，自上而下、行内自左向右，共 width*height*4 字节
VadgBuffer file{};
VadgStatusInfo status{};
VadgAutoResult chosen{};
if (encodeVadgAuto(src, width * height * 4, width, height,
                   &file, &status, &chosen) != VADG_OK) {
    fprintf(stderr, "encode failed: %s\n", status.message);
} else {
    save("image.vadg", file.data, file.size);   // 自行实现文件写入
    vadgBufferFree(&file);
}

// 将完整 .vadg 文件解码回 RGBA8888
VadgImage image{};
if (decodeVadg(bytes.data(), bytes.size(), &image, &status) == VADG_OK) {
    use(image.rgba, image.width, image.height);  // 自行实现渲染
    vadgImageFree(&image);
}
```

`encodeVadgAuto()` 是最简的一键入口，`chosen` 回报实际选用的位深与方案。需要精细控制时，先调用 `vadgEncodeParamsInit()`，再以自定义 `VadgEncodeParams` 调用 `encodeVadg()`。仅解码构建不包含任何编码符号。

### JavaScript

`JavaScript/codec-lib/` 提供零依赖的单文件构建：`vadg-decode.min.js` 暴露全局 `VADG`，`vadg-all.min.js` 额外暴露 `VADGEncoder`。

在 canvas 上显示文件：

```html
<canvas id="view"></canvas>
<script src="./vadg-decode.min.js"></script>
<script>VADG.render('#view', './image.vadg');</script>
```

把用户选择的图片转码为 `.vadg`：

```html
<input id="file" type="file" accept="image/*">
<script src="./vadg-all.min.js"></script>
<script>
  document.getElementById('file').addEventListener('change', async (e) => {
    VADGEncoder.downloadVadg(await VADGEncoder.imageToVadg(e.target.files[0]), 'image.vadg');
  });
</script>
```

底层 API：`decodeVadg(bytes)` 返回 `{ width, height, rgba, ... }`；`encodeVadgAuto({ width, height, rgba })` 返回编码字节；`encodeVadgAutoDetailed()` 额外返回所选参数与分析信息。图片已在 `<img>` / `File` 中时可用 `imageToVadg()`。完整 API 见 `JavaScript/codec-lib/README.md`。

相同像素下，两种语言实现的输出逐字节一致；构建 / 测试与页面说明见 `JavaScript/usage-demo/README.md`。

---

## 版本与兼容性策略

**v1.1 变更摘要（Rev.25–27）**

- 编码端默认写 `version_minor=1` 的紧凑 LayerData：`raw_size`/`compressed_size` 由 u64 收窄为 u32，删除 `compression_ratio`；官方方案 Stage 由头字段推导，文件内不再写 Stage 描述符（仅 CUSTOM 保留自描述），全零 `cspc` 块省略。
- 解码端按 `version_minor` 同时读取 v1.1 紧凑布局与 v1.0 传统布局（含旧 52 字节头）。
- Rev.26：`S8` 扩展到 INDEXED 独立 RGB 索引颜色层，不再仅限 alpha 与联合盘，`filter_method` 仍强制 0。
- Rev.27：彻底删除 `S4`(0x04) 与 `CTX_ARITH`(0x05)，两编号永久退役；方案收敛为 S0/S8/CUSTOM，算法构建块仅 `ALPHA_PLANE_CTX`。实测 S8 在结构化索引矩阵上普遍更优，解码器体积因移除区间编码实现而减小。
- 实现侧移除已退役的 S1/RLE/Huffman，滤波 0 走 memcpy；自动编码、联合盘、滤波 1–4 提供可编译开关。

**兼容性规则**

- **次版本递增**：新增辅助块、算法编号、枚举值或 flags 位等向后兼容扩展；旧解码端按值域规则跳过未知辅助块。
- **主版本递增**：改变签名、字节序、头字段结构、块通用结构、关键块语义等不兼容变更。
- **单向兼容**：新解码器可读 v1.0 文件与旧 52 字节头；旧解码器不可读 v1.1 文件。`color_model` 字段占用原保留字节（原要求为 0），故启用前写出的合规文件可被新解码器正确识别，但旧解码器遇 `color_model = 1` 会因保留位非 0 拒绝。

规格目前为**草案**；由于尚未正式发布，无需为旧文件提供迁移路径。

---

## 实现安全须知

- **整数溢出**：所有 `2^d`、`N×B`、`H×row_bytes`、`W×3×color_depth` 计算必须使用 ≥64 位整数。
- **内存与尺寸上限**：建议限制 `raw_size ≤ 1 GiB`、`width×height ≤ 2^30`，超限可判致命错误；INDEXED 调色盘恒 ≤512 KiB。
- **解压炸弹**：限制 `compressed_size` 与 `raw_size` 的膨胀比（如 ≤1000:1）。
- **分段数量**：限制单个逻辑体的分段数（如 ≤65535），防止恶意构造大量小块。
- **私有算法/私有格式**：仅接受可信来源，避免执行不可信参数。
- **`compression_ratio` 仅为提示**（v1.0）：不得用它替代 `raw_size`/`compressed_size` 做长度计算或内存分配。

---

## 解码器一致性等级

| 等级 | 必须支持的方案 | 必须支持的能力 |
| --- | --- | --- |
| **L1 基础** | 两方案字段均为 `S0` 的文件（两模型均可） | 签名与头（含 CRC）、`color_model` 判定、关键块（含分段）、滤波 0、两种表示模型的调色盘布局、关键/辅助块规则、致命错误处理 |
| **L2 标准** | `S0`、`S8` | L1 + `ALPHA_PLANE_CTX` + 常用辅助块（`cspc`/`gama`/`phys`/`bkgd`/`ornt`/`time`/`meta`） |
| **L3 完整** | `S0`/`S8`/`CUSTOM` | L2 + `CUSTOM` 自描述 Stage + `iccp`/`comp`/`extd` + 超大图层分段处理 |

解码器不得声明超出实际支持范围的等级；两个方案字段各自独立判断。

---

## 参与贡献

VADG 处于"规格草案 + 参考实现"阶段，欢迎以下方向的贡献：

1. **参考实现**：编码端与解码端（建议先 L1，再逐步覆盖 L2/L3），附跨语言一致性用例。
2. **一致性测试集**：覆盖规格第 13 章每项校验（尤其模型绑定 #26/#27、关键块集合一致性 #29）的合法与非法样本。
3. **基准测试**：在真实图像集上实测各方案的完整文件字节数与编解码耗时。
4. **规格勘误**：任何与实现冲突、语义含糊或内部矛盾的表述，欢迎提 Issue 说明场景与期望行为。

提交 PR 时请同步更新受影响的章节——速查表、校验清单、合规声明与伪代码在规格中互相关联，改动一处通常需要全文同步。仓库地址、CI 状态与行为准则待初始化后补充。

---

## 术语速查

| 术语 | 含义 |
| --- | --- |
| 位深 | 索引色模式下为索引位数（决定可寻址上限 `2^位深`，实际项数从块长推导、可非 2 的幂）；非索引色模式下为每通道或每 alpha 样本的位数（1–16） |
| 表示模型 | `color_model` 指明是否为索引色模式：`0` = 是（INDEXED），`1` = 否（NON_INDEXED，无调色盘） |
| 层 | 颜色层或 alpha 层，各有独立像素数据、滤波与压缩流水线；联合盘模式下仅保留一个颜色层 |
| 联合调色盘 | `flags.bit5` 指明"双层独立盘"还是"单张 RGBA 联合盘"，仅索引色模式可用 |
| 阶段（Stage） | 压缩流水线中的一级操作，携带 `algorithm_id`、`params` 与 `compressed_size` |
| 方案（scheme） | 单层预定义的 Stage 流水线，由 `color_scheme_id`/`alpha_scheme_id` 指定，隐含适用模型与层 |
| 扫描线 | 图像一行像素对应的（打包后）字节序列，自上而下、行内自左向右 |
| 段（segment） | 同类型连续块的 `chunk_data` 顺序拼接为一个逻辑数据体（仅图层使用） |
| 关键块 / 辅助块 | 由 `chunk_id` 最高位区分：必须理解（关键）或可安全忽略（辅助） |
| 有损 | 编码后像素未被精确还原；由 `flags.bit4`（`COLOR_QUANTIZED`）标记 |

---

## 规范引用与许可证

| 文件 | 用途 |
| --- | --- |
| PNG 规范（ISO/IEC 15948:2004 / W3C PNG 1.2） | 块结构、CRC、行滤波、gamma/色度/物理尺寸等设计参考 |
| ICC.1 | `iccp` 块中嵌入的色彩特性文件 |
| IEEE 754-2008 | `F16`/`F32` 浮点 alpha 的位模式 |
| RFC 3629（UTF-8） | `meta` 块中文本编码 |

VADG 借鉴这些成熟格式的**思路**而非具体取值：签名首字节独立选 `0xA5` 与 PNG 明确区分，块类型改用 1 字节编号节省开销，并保留可变位深、双层独立压缩、层顺序可配置等原创特性。

本项目采用 [Apache License 2.0](LICENSE)。规格文本与参考实现均按该许可证提供；贡献代码时遵守同一许可证。
