# VADG Format — Variable Alpha Depth Graphic

> **面向 UI 界面资产的开放栅格图像格式**：颜色索引位深与 alpha 位深均可按素材实际需要取值（0–16bit）；默认双层独立压缩，也可选用带 alpha 的联合 RGBA 调色盘进一步压小。在颜色数少、低位深下，比 PNG / JPEG / WebP 更省体积，且不牺牲像素精度。

![spec version](https://img.shields.io/badge/spec-v1.0--Draft-blue) ![status](https://img.shields.io/badge/status-Draft-orange) ![extension](https://img.shields.io/badge/.vadg-image%2Fvnd.vadg-green)

**项目名称与格式名称**：可变alpha位深图像格式， 本仓库名为 `vadg-image-format`（GitHub 上 `vadg` 相关仓库逾百个，加后缀以便区分）；**格式名称仍为 VADG**，文件扩展名 `.vadg`、魔数 `A5 56 41 44 47 0D 0A 1A 0A`、C/JS API 名称均保持不变。

- 仓库名称：`vadg-format`
- 格式名称：VADG（Variable Alpha Depth Graphic）
- 文件扩展名：`.vadg`
- 建议 MIME 类型：`image/vnd.vadg`（兼容环境可用 `image/x-vadg`）
- 当前规范：`VADG_格式规格说明书_v1.0`（草案）

---

## 目录

- [为什么是 VADG：UI 素材的专属解法](#为什么是-vadgui-素材的专属解法)
- [VADG 的作用：它解决什么问题](#vadg-的作用它解决什么问题)
  - [开放格式：内容组织形式由开发者自定义](#开放格式内容组织形式由开发者自定义)
- [适用与不适用场景](#适用与不适用场景)
- [格式概览](#格式概览)
- [压缩方案速查](#压缩方案速查)
- [选型建议（非规范性）](#选型建议非规范性)
- [快速上手：一个最小 VADG 文件长什么样](#快速上手一个最小-vadg-文件长什么样)
- [解码器一致性等级](#解码器一致性等级)
- [文档与规范索引](#文档与规范索引)
- [仓库结构与构建](#仓库结构与构建)
- [非目标（v1.0 范围外）](#非目标v10-范围外)
- [版本与兼容性策略](#版本与兼容性策略)
- [实现安全须知](#实现安全须知)
- [参与贡献](#参与贡献)
- [术语速查](#术语速查)
- [规范性引用](#规范性引用)
- [许可证](#许可证)

---

## 为什么是 VADG：专注于UI 素材与LOGO

LOGO、UI 图标、按钮、贴图、精灵图有一组非常固定的特征：一套主题往往只有十几到几十种颜色，图标常落在 4–32 色之间；alpha 绝大多数像素要么全透明、要么全不透明，只有圆角、描边、投影与抗锯齿边缘那一圈需要中间过渡值。这让「按实际内容降低位深」成为最有效的瘦身手段：颜色索引压到 2–5bit、alpha 压到 1–4bit，体积成倍下降，而肉眼几乎看不出差别。

传统格式没有给这个自由度：

| 传统格式 | 在 UI 素材上的问题 |
| --- | --- |
| **PNG-32 / PNG-24** | alpha 固定 8bit，即使只需要二值遮罩也要为每个像素付满 8bit；纯色图标体积无谓偏大浪费。 |
| **PNG-8（调色盘）** | 索引位深可调，但透明度绑定在调色盘项上（`tRNS` 每项一个 alpha），「同色不同透明度」无法表达；抗锯齿边缘被强行归到全透明/全不透明两档，出现明显锯齿与白边（halo）。想补过渡层次只能往调色盘塞中间色，刚省下的位深优势立刻被吃回去。 |
| **WebP（无损 VP8L）** | 颜色与 alpha 仍按固定 8bit 组织，既不能把 alpha 压到 1–4bit，也没有「索引位深按实际色数取值」这条路；对大面积纯色、色数极少的 UI 素材，体积通常压不到 PNG-8 的水平。 |
| **WebP / JPEG（有损）** | 8×8 块DCT变换与量化会改变像素：按钮色值漂离设计值、1px 描边粗细不匀、直线轻微弯曲、圆角发虚；多倍图与九宫格拉伸会同步放大这些失真。UI 的几何与色值本身就是设计表达，不适合被「看起来差不多」地近似。 |

VADG 把「省体积」与「改像素」彻底分开：

- **位深交给编码者**：`color_depth` 与 `alpha_depth` 可各自取 0–16bit。4 色图标用 2bit 颜色索引 + 4bit alpha，单像素总开销仅 6bit，边缘仍保留可辨的半透明过渡，不再出现锯齿白边，也无需额外遮罩图。
- **两层独立压缩**：RGB层用 `S4`（邻域上下文算术），alpha 层用 `S8`（位平面上下文），各自选最合适的策略；默认采用无损压缩算法。
- **联合 RGBA 调色盘（可选）**：对「少数颜色 × 少数 alpha 级」的 UI/LOGO，改用一张带 A 的稀疏调色盘（`flags.bit5`），在内存中与双层方案比较体积后自动选更小的；解码像素逐字节一致。
- **像素级精确**：输出色值可以做到与 CSS / 主题 设计值 完全一致，没有滤波后造成的颜色漂移。1px 线、圆角、直角保持设计稿原样，适合自动化视觉回归与 1x/2x/3x 多倍图导出.

> 以上对传统格式的描述是对其公开编码方式的定性说明，用于解释 VADG 的设计动机，不构成基准测试结论；实际选型请以目标素材集上的实测体积与质量对比为准。

### 适用领域

VADG 专注 UI 界面图与图标：颜色数少、低位深下优势明显。它不追求照片、动画、隔行等宽泛场景——这些场景 PNG / JPEG / WebP 已有成熟生态与更优的体积表现。在小尺寸图标领域，vadg的体积可以接近SVG的，适用于没有SVG支持的领域(嵌入式)，且vadg的解码器体积远小于SVG解码器。

### 核心想法：把参数交给设计者

VADG（**Var**iable **A**lpha **D**epth **G**raphic）从可变 alpha 位深出发，但不止于此：文件头自描述表示模型、位深、调色盘与两层压缩方案，编码者可按内容精细调节，一句话概括：

> **精度应当按需分配，而不是由格式代答。**

再叠加两条结构性设计：**颜色层与 alpha 层可分离独立压缩，也可合并为一张带 alpha 的联合索引盘**，以及**压缩算法以「方案（scheme）」为单位注册、可扩展**。

如果一个logo/图标只用到了3种颜色，那么vadg就可以选择2bit的RGB位深(4色调色盘)，和3bit位深alpha抗边缘锯齿，体积可以压到8bit的一半以下，而PNG和Webp做不到。

## VADG 的作用：它解决什么问题

| 能力 | 说明 | 带来的收益 |
| --- | --- | --- |
| **可变 alpha 位深（0–16bit）** | 每个像素的 alpha 只占 `alpha_depth` 位，MSB-first 打包 | 二值遮罩 1bit、UI 抗锯齿 3–4bit、平滑渐变 8–16bit，体积随需求线性收缩 |
| **可变调色盘位深（0–16bit）** | 位深给出索引可寻址上限 `2^位深`，调色盘**只写实际用到的项数**（可非 2 的幂，与每通道精度 `color_format` 互相独立） | 4 色图标只用 2bit/像素且调色盘只占 4 项；用到 5 色的图不必补齐到 8 项 |
| **两种表示模型** | 索引色模式 `INDEXED`（双调色盘 + 索引）与非索引色模式 `NON_INDEXED`（无调色盘，R/G/B 与 alpha 样本按位深打包后压缩） | UI 素材色数少时选索引色模式省像素字节；色数确实很多时才选非索引色模式 |
| **颜色层 / alpha 层独立压缩** | 两层各有独立的 `filter_method`、Stage 流水线与压缩率声明，存储顺序由 `flags.bit0` 指定 | 可用完全不同的策略对付两类数据：索引矩阵与位平面各得其所 |
| **联合 RGBA 调色盘（Rev.24）** | `flags.bit5=1` 时只写一张带 A 的稀疏盘，按实际出现的 `(RGB, α)` 组合建项，无 alpha 层；编码器与双层盘比较体积后择小 | UI/LOGO 中每色只配少数 alpha 级时，省掉 alpha 组固定开销与多余索引位 |
| **方案级压缩注册表** | 3 个分层方案（S0/S4/S8）+ `CUSTOM`(0xFF)，算法构建块由 `CUSTOM` 自描述；方案隐含适用模型与适用层 | 编码端「选方案即完成配置」，新增算法只需分配编号，不动文件结构 |
| **头部自描述** | 读完 36 字节头即可推出：表示模型、有无调色盘、有无 alpha、两层流水线、应出现哪些关键块 | 解码器在解析任何块之前就能完成校验与内存预估；头比旧版 52 字节更省 |
| **类型化块 + CRC** | 「长度(u32) + 类型(u8) + 数据 + CRC32」四段式，头部亦有 `header_crc32` | 流式解析、逐块检错、损坏可定位 |
| **向前兼容的扩展机制** | 辅助块（`chunk_id ≥ 0x80`）可安全跳过；未知关键块才报致命错误；`header_size` 允许跳过长头 | 老解码器不会因新增辅助信息而失效 |
| **色彩与呈现元数据** | `cspc`/`iccp`/`gama`/`phys`/`bkgd`/`ornt`/`time`/`meta` 等辅助块 | 跨设备颜色一致、正确尺寸与朝向、透明合成有依据 |

一句话总结：**VADG 的目标不是通吃所有图像，而是在 UI 界面图与图标这个专一领域，把「位深、表示模型、压缩策略」这三个原本被格式写死的自由度还给使用方**，同时保留 PNG 那一套久经验证的块结构与错误处理纪律。

### 开放格式：内容组织形式由开发者自定义

VADG 是一种**开放格式**：它规定的只是「如何把一张图的组织方式自描述地写进文件」，至于这张图究竟怎么组织，完全交给编码者。可以自行开关与组合的维度包括：

| 可自定义的维度 | 承载字段 | 可选取值 |
| --- | --- | --- |
| 是否为索引色模式 | `color_model` | `0x00` = 是（`INDEXED`，调色盘 + 索引）/ `0x01` = 否（`NON_INDEXED`，无调色盘） |
| 是否使用 alpha 层 | `alpha_depth` + `flags.bit1` | `0` = 不含独立 alpha 层（联合盘下 alpha 来自表项 A，bit1 仍为 1）；`1–16` = 按需取位深 |
| 调色盘布局 | `flags.bit5` | `0` = 双层独立盘（默认）；`1` = 联合 RGBA 盘（仅索引色模式） |
| RGB 层的位深 | `color_depth`（配合 `color_format`） | 1–16bit；索引色模式下为索引位数，非索引色模式下为每通道位数 |
| alpha 层的位深 | `alpha_depth`（配合 `alpha_format`） | 1–16bit，编码格式可选 U8 / U16 / F16 / F32 |
| 每一层的具体压缩算法 | `color_scheme_id` / `alpha_scheme_id` | 3 个编码器方案 `S0`/`S4`/`S8` 两层各自独立选取；或 `CUSTOM`(0xFF)，由该层 `stages` 自描述 |
| 每一层的滤波方式 | 各层 LayerData 的 `filter_method` | None / Sub / Up / Average / Paeth，两层可以不同 |
| 层的存储顺序 | `flags.bit0` | 颜色层在前 / alpha 层在前 |
| 附加元数据 | 辅助块（`chunk_id ≥ 0x80`） | 色彩空间、ICC 配置、gamma、物理尺寸、背景色、朝向、时间、自定义 `meta` / `extd` |

这些维度彼此**正交**：任何合法组合都写进同一套文件结构，解码端读完 36 字节头就能完整推出「这张图是怎么组织的」——用不用调色盘、有没有 alpha、各层多少位、各层怎么压、块该按什么顺序出现，全部不需要外部配置，也不依赖任何隐含约定。

因此开发者完全可以基于 VADG 的骨架派生出**自己的私有格式**：固定某几个字段只暴露自己需要的取值、只实现用到的方案编号、用 `CUSTOM` 接入自研压缩算法、用 `extd` / `meta` 辅助块携带业务私有信息。由于辅助块对未知解码器可安全跳过，派生格式与通用 VADG 解码器之间仍能保持基本的互操作能力。本规格公开了全部字段定义与编解码流程，不隐藏任何必选的私有约定，规格说明书本身即为完整实现依据。


---

## 适用与不适用场景

**适合**

- **UI 图标 / 精灵图 / 贴图**：颜色少、alpha 近二元但边缘需抗锯齿（INDEXED + `S8`）。
- **按钮 / 卡片 / 界面装饰元素**：十几到几十种主题色，需与设计 token 精确一致（INDEXED + `S4`）。
- **需要精确控制调色盘的像素艺术**：逐位可选的索引位深可精确卡住色数。
- **需要「按位深预算归档」的 UI 资产**：同一张图可输出 1bit/3bit/8bit/16bit alpha 多个规格。

**不适合**

- **动画 / 多帧**：v1.0 明确不支持（`flags.bit3` 预留且必须为 0）。
- **隔行扫描**：`interlace_method` 只允许 0。
- **照片 / 连续色调照片类资源**：传统格式在这些场景更成熟、通常也更省体积，VADG 不与其竞争。
- **追求即插即用的生态兼容**：VADG 尚无浏览器与主流图像库原生支持，需要自带解码器；对通用分发场景 PNG/JPEG/WebP 仍是更稳妥的选择。

---



---

## 压缩方案速查

文件头两个方案字段共用同一张注册表：

| ID | 名称 | Stage 流水线 | 适用模型 | 适用层 | 有损 | 解码等级 |
| --- | --- | --- | --- | --- | --- | --- |
| `0x00` | `S0` / NONE | 空（不压缩） | 两模型 | 两层 | 否 | L1 |
| `0x04` | `S4` / CTX_ARITH | 邻域上下文位平面区间编码 | 两模型 | 两层 | 否 | L2 |
| `0x08` | `S8` / ALPHA_PLANE_CTX | 位平面 + 邻域上下文 | 仅 INDEXED | alpha 层；或 bit5=1 的联合盘颜色层 | 否 | L3 |
| `0xFF` | `CUSTOM` | 由该层 LayerData 的 `stages` 自描述 | 两模型 | 两层 | 依实际 | 依实际 |



---

## 选型建议（非规范性）

以下组合是**经验性建议**，不写入文件、不构成格式要求；UI 素材以 INDEXED 模型为主，实际收益以完整文件字节数实测为准。

| 组合 | 模型 | UI 场景 | 颜色层压缩 | alpha 层压缩 |
| --- | --- | --- | --- | --- |
| `R1` | INDEXED | 图标 / 贴图 / 精灵图（近二元 alpha + 抗锯齿边缘） | `S4`（filter 0） | `S8`（filter 必须 0） |
| `R2` | INDEXED | 按钮 / 卡片 / 有渐变过渡的界面元素 | `S4`（filter 0） | `S4`（filter 0） |
| `R3` | INDEXED | 不透明 UI 素材 / 纯色底图 | `S4`（filter 0） | `S0`（`alpha_depth=0`） |
| `R4` | INDEXED | 极小图或需 L1 兼容 | `S0` | `S0` |

**索引色模式与非索引色模式的分界点**约为调色盘接近填满（索引位深 ≥ 8）；UI 素材色数少，索引色模式明显更优。评估总体积必须比较完整文件字节数——`compression_ratio` 是逐层字段，不反映调色盘省略带来的收益。

---

## 仓库结构与构建

推荐 GitHub 仓库名：**`vadg-image-format`**（描述可写 `VADG Image Format — an open raster image format with variable color/alpha depth`）。GitHub 上名称含 `vadg` 的仓库已逾百个，且存在直接同名仓库，故仓库名加后缀区分；格式名 VADG 及所有 API / 文件魔数不变。

仓库按实现语言 / 平台分为 C/C++ 与 JavaScript 两条线，每条线内部再分为 `codec-lib`（可复用库）与 `usage-demo`（可直接运行的示例 / 工具）。

| 路径 | 内容 |
| --- | --- |
| `README.md` | 项目概览与格式速查（本文档） |
| `C_C++/使用说明.md` / `JavaScript/使用说明.md` | 两个平台的完整上手指南（构建 / 集成 / API / 示例 / 常见问题） |
| `VADG_格式规格说明书_v1.0.md` | 完整规范性文本，是实现与一致性测试的依据 |
| `C_C++/codec-lib/` | C++17 参考编解码器：C ABI 头文件、实现、CMake 构建脚本与测试 |
| `C_C++/usage-demo/viewer-vc/` | Win32 / GDI+ 图像查看与生成工具（可选，依赖 GDI+） |
| `C_C++/usage-demo/viewer-qt/` | 跨平台 Qt 查看器 / 转码器，功能与 Win32 版对齐，静态链接 codec |
| `C_C++/usage-demo/tools/` | 历史实验与验证程序，非核心库，仅供研究参考 |
| `JavaScript/codec-lib/` | 仅供引用的 JavaScript 库文件：ESM 入口、算法源码、`vadg-decode.min.js` 与 `vadg-encode.min.js` 单文件及 API 说明 |
| `JavaScript/usage-demo/` | Node 工程：构建 / 测试脚本与测试代码；`viewer/` 为可直接双击打开的浏览器查看 / 转码页面 |
| `release/v1.0.0/` | 对应 GitHub Release 的预编译附件布局：C++ x64/x86 × 动态/静态 × 仅解码/完整版、JS 两个 min 版本与浏览器查看 / 转码页面 |
| `.github/workflows/release.yml` | 推送 `v*` tag 时自动构建全部 C++/JS 变体并上传到同名 Release |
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

`release/v1.0.0/` 按 GitHub Release 的附件结构组织，**每个端都提供「仅解码」与「编解码完整」两个版本**：

```
release/v1.0.0/
├── C_C++/{win-x64,win-x86}/{dynamic,static}/{decode-only,encode-decode}/
└── JavaScript/{decode-only,encode-decode,viewer}/
```

- C++：`-DVADG_DECODE_ONLY=ON` 构建仅解码版，`vadg_static` 目标构建静态库；`vadg_test` 始终完整编译以覆盖往返测试。8 个变体已全部提供预编译二进制，统一由 MinGW-w64 GCC 16.2 以体积优化配置（`-Os` + 段级裁剪 + 关闭异常/RTTI + strip，CMake 选项 `VADG_SIZE_OPT` 默认开启）构建，较优化前缩减 72–78%，DLL 仅依赖系统自带的 `KERNEL32.dll` 与 `msvcrt.dll`，均已通过往返自测与独立链接验证。
- JavaScript：`vadg-decode.min.js` 仅解码；`vadg-all.min.js` 同时暴露 `VADG` 与 `VADGEncoder`，一个文件完成编解码；`viewer/` 提供可直接双击打开的查看 / 转码页面。
- 详见 `release/v1.0.0/README.md` 与 `BUILD_MATRIX.md`（含每个变体的文件清单、编译器与本地复现命令）。`SHA256SUMS.txt` 覆盖发布目录下全部 48 个文件。

### 构建查看器（可选，Windows）

在 “Developer Command Prompt for VS” 中运行 `C_C++/usage-demo/viewer/build.bat`；无 MSVC 时可运行 `C_C++/usage-demo/viewer/build_zig.bat`（需 Zig）。运行时请将构建出的 `vadg.dll` 放在 `vadg_viewer.exe` 同一目录。

### 构建 Qt 查看器（跨平台）

codec 是标准 C++17 且对外只有 C ABI，可在 Qt 下直接静态链接，无需先生成 DLL/SO。需要 Qt 5.15+ 或 Qt 6 的 Widgets 模块：

```bash
cmake -S C_C++/usage-demo/viewer-qt -B build-viewer-qt
cmake --build build-viewer-qt
```

生成的 `vadg-viewer-qt` 与 Win32 版功能对齐（分层位深 / 方案 / 调色盘方式、调色盘预览、生成预览、保存 `.vadg`），并额外支持打开已有 `.vadg`；详见 `C_C++/usage-demo/viewer-qt/README.md`。

### 浏览器端解码与转码

`JavaScript/codec-lib/` 存放供引用的解码 / 编码库文件。静态页面引入 `vadg-decode.min.js` 后，一个 canvas 加一个 URL 即可显示；引入 `vadg-encode.min.js` 可把 PNG/JPEG/WebP 等图片转成 `.vadg`；引入 `vadg-all.min.js` 则同时得到 `VADG` 和 `VADGEncoder` 两个全局对象。单文件都是 IIFE，零外部依赖。需要 Node 运行的构建脚本与测试、以及可直接双击打开的查看 / 转码页面在 `JavaScript/usage-demo/`（`viewer/viewer.html`，无需本地服务器），其编码参数与 C++ 查看器一致：RGB 层与 Alpha 层分别分组，每层独立选择位深与方案；扫描线滤波由编码器按方案自动择优，不再作为界面选项。C++ 与 JavaScript 编码器现已统一调色盘、RLE、辅助块与 zstd 输出策略，相同选项产出逐字节相同的 `.vadg`（11 组对照全部通过）。两端还提供**一键自动优化接口** `encodeVadgAuto`：只需输入解码后的 RGBA8888 字节流，编码器自动统计颜色 / Alpha 级数、聚类 ±2 内的相近色后选最小位深（如 216 色 → 8 位调色盘，全不透明图去掉 Alpha 层），调色盘固定 ADAPTIVE，并穷举所有合法方案取体积最小者；Rev.24 起自动编码器还会用同一份量化结果构造联合 RGBA 盘候选，与双层盘在内存中比较完整文件字节数后择小；C++ 通过 `VadgAutoResult` 回报所选参数，JS 用 `encodeVadgAutoDetailed()` 返回分析信息（`analysis.jointPalette`），三个 viewer 均有「自动优化生成」按钮，两端输出逐字节一致。浏览器 viewer 另提供**手动限制联合盘大小**：「联合盘颜色数 N」+「半透明色保留数」把全透明像素合并为唯一一项，半透明色独占保留数个槽（默认 `floor(sqrt(N)×0.25)`：N<16 为 0、16–63 为 1、64–143 为 2，改动 N 时自动更新，用户可手动覆盖；不透明色独占其余槽位、两类互不挤占），代表值从真实 Alpha 直方图按频率加权聚类取得（非等距固定档位，整图单色时多余槽位全部转成边缘 Alpha 级）；相近到肉眼不可分辨的 RGB 会按感知距离并入其一；当某一类组合数多于该类槽位且前若干项覆盖该类像素超过 80% 时**直接取高频项保住画面轮廓**（细节在极小 N 下本就留不住），否则槽位按「感知色组 → 精确 RGB → 追加 Alpha 档」三级去重后用 `count^0.5 × 距离²` 选种分配（大直方图只对中位切分代表色做轻量归组），既让少量边缘像素能战胜主色重复档，也不会让同一深色的多个 alpha 档占满色格；其余空槽按重建误差补齐；最终槽位按 Morton RGB 局部性排序（Alpha 作次级键）再映射索引，让相近色占用相邻槽号以改善 S4/S8 差分压缩（无损，S0 体积不变，手工指定的调色盘不重排）；库 API 为 `buildJointPaletteLimited()` 或 `encodeVadg({jointMaxColors, jointSemiColorCount, jointColorMergeEpsilon, jointOutlineCoverage})`。API 与集成方式见 `JavaScript/codec-lib/README.md`，构建 / 测试与页面说明见 `JavaScript/usage-demo/README.md`。该页面已随 `release/v1.0.0/JavaScript/viewer/` 一起发布。

```html
<canvas id="view"></canvas>
<script src="./vadg-decode.min.js"></script>
<script>VADG.render('#view', './image.vadg');</script>
```

```html
<input id="file" type="file" accept="image/*">
<script src="./vadg-encode.min.js"></script>
<script>
  document.getElementById('file').addEventListener('change', async (e) => {
    VADGEncoder.downloadVadg(await VADGEncoder.imageToVadg(e.target.files[0]), 'image.vadg');
  });
</script>
```

---

## 非目标（v1.0 范围外）

- **动画与多帧**：`flags.bit3`（`HAS_ANIMATION`）预留且必须为 0；未来通过新增 `anim`/`fram` 等关键块扩展，无需改动现有块结构。
- **隔行扫描**：`interlace_method` 只允许 `0`（逐行），其他值必须报错。
- **渐进式显示**：v1.0 已彻底移除相关设计。
- **共享字典压缩**：`comp` 辅助块编号保留，但 v1.0 无任何官方算法引用它。
- **改变已有字段语义**：任何扩展都不得改变既有字段的含义与长度。

---

## 版本与兼容性策略

- **次版本递增**：新增辅助块、新增算法编号、新增枚举值、新增 flags 位等向后兼容扩展；旧解码端按值域规则跳过未知辅助块。
- **主版本递增**：改变签名、字节序、头字段结构、块通用结构、关键块语义等不兼容变更。
- **`color_model` 字段的兼容性**：该字段占用原保留字节（原要求为 0），而 `0x00` 定义为 INDEXED，因此在该字段启用之前写出的合规文件可被新解码器正确识别（向后兼容）；但旧解码器遇到 `color_model = 1` 会因保留位非 0 而拒绝，属**单向不兼容（旧读新）**。

规格目前为**草案**状态；由于尚未正式发布，无需为旧文件提供迁移路径。

---

## 实现安全须知

- **整数溢出**：所有 `2^d`、`N×B`、`H×row_bytes`、`W×3×color_depth` 计算必须使用 ≥64 位整数。
- **内存与尺寸上限**：建议默认限制 `raw_size ≤ 1 GiB`、`width×height ≤ 2^30`，超限可判为致命错误。
- **解压炸弹**：限制 `compressed_size` 与 `raw_size` 的膨胀比（如 ≤ 1000:1）。
- **分段数量**：限制单个逻辑体的分段数（如 ≤ 65535），防止恶意构造大量小块。
- **私有算法/私有格式**：仅接受可信来源，避免执行不可信参数。
- **`compression_ratio` 仅为提示**：不得用它替代 `raw_size`/`compressed_size` 做长度计算或内存分配。

---

## 参与贡献

VADG 目前处于「规格草案 + 参考实现」阶段，以下方向的贡献都特别欢迎：

1. **参考实现**：编码端与解码端（建议先实现 L1，再逐步覆盖 L2/L3），并附带跨语言的一致性测试用例。
2. **一致性测试集**：覆盖规格第 13 章的每一项校验（尤其是模型绑定 #26/#27、关键块集合一致性 #29）的合法与非法样本文件。
3. **基准测试**：在真实图像集上实测各方案的完整文件字节数与编解码耗时，替换规格中标注为「经验估计」的压缩率区间。
4. **规格勘误**：任何与实现冲突、语义含糊或内部矛盾的表述，都欢迎提 Issue 说明场景与期望行为。

提交 PR 时请同步更新受影响的章节（速查表、校验清单、合规声明与伪代码在规格中是**互相关联**的，改动一处通常需要全文同步）。

> 仓库地址、CI 状态、代码风格约定与行为准则待仓库初始化后补充。

---

## 术语速查

| 术语 | 含义 |
| --- | --- |
| 位深 | 索引色模式下为索引位数（决定调色盘可寻址上限 `2^位深`，实际项数从块长推导、可非 2 的幂）；非索引色模式下为每个颜色通道或每个 alpha 样本的位数（1–16） |
| 表示模型 | 头字段 `color_model` 指明是否为索引色模式：`0` = 是（INDEXED，调色盘 + 索引），`1` = 否（NON_INDEXED，无调色盘） |
| 层 | 颜色层或 alpha 层，各自拥有独立的像素数据、滤波与压缩流水线；联合盘模式下仅保留一个颜色层 |
| 联合调色盘 | `flags.bit5` 指明是「双层独立盘」还是「单张 RGBA 联合盘」，仅索引色模式可用 |
| 阶段（Stage） | 压缩流水线中的一级压缩/编码操作，携带 `algorithm_id`、`params` 与 `compressed_size` |
| 方案（scheme） | 单层预定义的 Stage 流水线，由头字段 `color_scheme_id`/`alpha_scheme_id` 指定，并隐含适用模型与适用层 |
| 扫描线 | 图像一行像素对应的（打包后）字节序列，自上而下、行内自左向右 |
| 段（segment） | 同一类型的多个连续块，其 `chunk_data` 按顺序拼接为一个逻辑数据体（仅图层使用） |
| 关键块 / 辅助块 | 由 `chunk_id` 最高位区分：解码器必须理解（关键）或可安全忽略（辅助） |
| 有损 | 编码后像素未被精确还原；由头字段 `flags.bit4`（`COLOR_QUANTIZED`）标记 |

---

## 规范性引用

| 文件 | 用途 |
| --- | --- |
| PNG 规范（ISO/IEC 15948:2004 / W3C PNG 1.2） | 块结构、CRC、行滤波、gamma/色度/物理尺寸等设计参考 |
| ICC.1（ICC 色彩特性文件规范） | `iccp` 块中嵌入的色彩特性文件 |
| IEEE 754-2008 | `F16`/`F32` 浮点 alpha 的位模式 |
| RFC 3629（UTF-8） | `meta` 块中文本编码 |

VADG 借鉴的是这些成熟格式的**思路**而非具体取值：签名首字节独立选取 `0xA5` 与 PNG 明确区分，块类型改用 1 字节编号以节省开销，并保留可变位深、双层独立压缩、层顺序可配置等原创特性。

---

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。规格文本与参考实现均按该许可证提供；贡献代码时请遵守同一许可证。

---
