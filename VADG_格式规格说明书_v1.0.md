# VariableAlphaDepthGraphic（.vadg）文件格式规格说明书

**版本：1.1（修订 27 / Rev.27，向下兼容 v1.0 读取）**
**状态：草案（Draft）—— 用于指导 VADG 编码/解码程序的编写**
**日期：2026-12-04**

> 本文件规定 VADG 的完整格式与编解码要求，是实现与一致性测试的唯一 normative 依据。文件名沿用 `VADG_格式规格说明书_v1.0.md`，正文已更新至 v1.1 / Rev.27。历史修订记录集中在文末「修订记录」，正文只描述当前版本。
>
> **阅读指引**：第 1–3 章是背景与数据表示约定；第 4–9 章是文件结构（头、调色盘、块、图层、压缩方案、辅助块）；第 10–11 章是编码与解码流程；第 12–17 章是错误、校验、等级与合规要求；附录提供字段速查、字节级示例、CRC 参考实现与版本演进说明。实现者可从附录 A 入手，再按第 4–9 章逐项落实。

---

## 1. 引言

### 1.1 目的

本规格定义 VADG（VariableAlphaDepthGraphic，扩展名 `.vadg`）格式版本 1.1，并提供 v1.0 传统布局的兼容读取定义。目标是面向 UI 界面资产，提供一种**alpha 位深与调色盘位深均可变**、**颜色层与 alpha 层独立存储与压缩**、**压缩算法可扩展**的栅格图像格式，同时支持**索引色（INDEXED）**与**非索引色（NON_INDEXED，无调色盘）**两种表示模型。

文件头自描述：仅凭 36 字节头即可判定表示模型、调色盘有无、alpha 有无，以及两层的压缩方案（见 4.2、8.1）。

### 1.2 设计动机

主流格式对 alpha 采用固定位深（PNG/WebP 为 8bit），无法按图像实际需求分配精度。VADG 的设计要点如下：

1. **精度按需分配**：alpha 与颜色索引位深均可取 0–16bit，由编码者按内容与体积预算选择（上限依据见附录 G）。
2. **两种表示模型**：由 `color_model` 指定。`INDEXED`（`0`，默认）用调色盘 + 索引，位深 `d` 给出可寻址上限 `2^d`，而**实际项数 `N` 从调色盘块长推导**（`N ≤ 2^d`，允许非 2 的幂）；`NON_INDEXED`（`1`）无调色盘，样本按 `color_depth` 位/通道、`alpha_depth` 位/alpha 打包后交由该层方案压缩。
   > "非索引色"只表示无调色盘与索引，并非直接存放 RGBA 字节；样本先按 3.1/3.4 打包为字节流，再按方案编码。
3. **两种调色盘布局**：默认**双层独立盘**（`RGB_PLT` + `ALF_PLT`）；`flags.bit5 = JOINT_PALETTE` 时改用**联合 RGBA 盘**——只写一个带 A 的 `RGB_PLT`、一个颜色层，`alpha_depth = 0`，最终 alpha 取表项 A。联合盘把实际出现的 `(RGB, α)` 组合当作稀疏项，适合每色只配少数 alpha 级的 UI/LOGO。非索引色模式无调色盘，也无联合模式。两组的先后顺序由 `flags.bit0` 指定。
4. **按层选择的精简方案**：只注册 2 个分层方案（S0/S8，见 8.1）与 1 种算法构建块（见 8.8）。头字段分别指定 `color_scheme_id` 与 `alpha_scheme_id`。S0 不压缩，S8 为索引色位平面上下文方案（alpha 层、独立 RGB 索引颜色层、联合盘颜色层）；`CUSTOM`（`0xFF`）保留逐层自描述。有损编码不是方案而是编码选项：量化颜色调色盘时置 `flags.bit4`（见 8.4）。滤波由各层独立指定。
5. **借鉴成熟惯例并有取舍**：签名结构、大端序、长度 + 类型 + 数据 + CRC 的块组织、关键/辅助块跳过机制借鉴 PNG；但签名字节独立选取，块类型改用 1 字节编号（而非 PNG 的 4 字节 ASCII）以节省开销（见 4.1、6.1、附录 E）。

### 1.3 术语与约定

| 术语 | 含义 |
| --- | --- |
| 位深（bit depth） | INDEXED 下为每个索引的二进制位数（决定可寻址上限 `2^d`，实际项数 ≤ 该上限、可非 2 的幂）；非索引色模式下为每个颜色通道或每个 alpha 样本的位数（1–16）。 |
| 表示模型（color model） | `color_model` 指明是否为索引色模式：`0` = 是（INDEXED），`1` = 否（NON_INDEXED）。见 4.2、5.4。 |
| 调色盘（palette） | 一组离散取值表；INDEXED 下颜色盘存颜色值、alpha 盘存 alpha 值；非索引色模式下不存在。 |
| 索引（index） | INDEXED 下像素数据中存储的整数，作为调色盘下标；非索引色模式下无索引。 |
| 层（layer） | 颜色层或 alpha 层，各有独立的像素数据、滤波与压缩流水线。 |
| 阶段（stage） | 压缩流水线中的一级压缩/编码操作。 |
| 方案（scheme） | 单层预定义的 Stage 流水线，由 `color_scheme_id`/`alpha_scheme_id` 指定（见 8.1），并隐含适用的表示模型。 |
| 有损（lossy） | 编码后像素未被精确还原；仅由调色盘量化产生，以 `flags.bit4` 声明（见 7.1.3）。 |
| 扫描线（scanline） | 图像一行像素对应的（打包后）字节序列。 |
| 段（segment） | 同一类型的多个连续块，其 `chunk_data` 顺序拼接为一个逻辑数据体（见 6.5）；v1.0 中仅图层可分段。 |
| 关键块 / 辅助块 | 解码器必须理解（关键）或可安全忽略（辅助）的块，由 `chunk_id` 值域区分（见 6.4）。 |
| 编码端 / 解码端 | 生成 / 读取 VADG 文件的一方。 |
| **必须（MUST）** | 规范性要求，不满足即不合规。 |
| **应当（SHOULD）** | 推荐做法，可以有理由地偏离。 |
| **可以（MAY）** | 可选做法。 |

### 1.4 数据类型约定

| 记号 | 含义 |
| --- | --- |
| `u8` / `u16` / `u32` / `u64` | 无符号 8 / 16 / 32 / 64 位整数（1 / 2 / 4 / 8 字节） |
| `byte[n]` | 长度为 n 的字节序列 |
| `chunk_id` | 块类型编号（u8），取值与分类见 6.2；文档中用助记名（如 `RGB_PLT`）指代，文件中仅存 1 字节编号 |

**字节序**：所有多字节整数必须（MUST）以大端序（网络字节序）存储，最高有效字节在前，与 PNG/JPEG/TIFF 一致。3.1 的位打包采用 MSB-first，与大端序自然位序一致。若未来改变字节序，必须提升主版本号。

### 1.5 规范性引用文件

| 文件 | 用途 |
| --- | --- |
| PNG 规范（ISO/IEC 15948:2004 / W3C PNG 1.2） | 块结构、CRC、行滤波、gamma/色度/物理尺寸等设计参考 |
| ICC.1 | `iccp` 块中嵌入的色彩特性文件 |
| IEEE 754-2008 | `F16`/`F32` 浮点 alpha 的位模式 |
| RFC 3629（UTF-8） | `meta` 块中文本编码 |

---

## 2. 总体结构

### 2.1 文件布局

文件由「签名 + 头字段 + 若干块 + 结束块」顺序构成。文件头共 **36 字节**（签名 9 + 头字段 27），数据块从偏移 36 开始。关键块的有无由 `color_model`、`color_depth`、`alpha_depth` 完全决定。

```text
偏移
0    ┌──────────────────────────────┐
     │ 签名 Signature    (9 B)      │  首字节 0xA5，后跟 "VADG"
9    ├──────────────────────────────┤
     │ 头字段 Header     (27 B)     │  全局参数 + header_crc32
36   ├──────────────────────────────┤
     │ [仅 INDEXED] RGB_PLT          │ ┐
     │ RGB_LYR（可多段）             │ ┘ 颜色组
     │ [仅 INDEXED 且 alpha_depth>0] │ ┐
     │ ALF_PLT + ALF_LYR（可多段）   │ ┘ alpha 组
     │ 辅助块 cspc/iccp/gama/phys/   │
     │   bkgd/ornt/time/meta/comp/   │  可安全忽略
     │   extd                        │
     │ IEND（长度 0）                │
     └──────────────────────────────┘
```

上图为 `flags.bit0 = 0`（默认，颜色在前）的布局；`bit0 = 1` 时两组互换。

- `color_model = 0`（INDEXED）：`RGB_PLT` 始终存在；`alpha_depth = 0` 时整个 alpha 组省略；`color_depth = 0` 时保留 `RGB_PLT`（1 项）但省略 `RGB_LYR`。
- `color_model = 1`（NON_INDEXED）：`RGB_PLT` 与 `ALF_PLT` 均必须省略；`RGB_LYR` 始终存在；`alpha_depth = 0` 时省略 `ALF_LYR`。
- 影响色彩解释的辅助块（`cspc`/`iccp`/`gama`/`bkgd`）应当（SHOULD）位于 `RGB_LYR` 之前（见 6.3）。

### 2.2 数据模型

解码端先读 `color_model` 再决定如何解释层数据。

**模型 A：INDEXED（`color_model = 0`，默认，双调色盘索引模型）**

- 颜色层：每像素存一个 `color_depth` 位索引 `c ∈ [0, N_color−1]`，指向 `RGB_PLT` 第 `c` 项得到 RGB(A)；`N_color` 为实际项数（从块长推导，≤ `2^color_depth`）。
- alpha 层：每像素存一个 `alpha_depth` 位索引 `a ∈ [0, N_alpha−1]`，指向 `ALF_PLT` 第 `a` 项得到 alpha 值。
- 例：`color_depth = 8` 时最多 256 项，实际可只列 137 项；`alpha_depth = 3` 时最多 8 项，可只列 5 个等级。

**模型 B：NON_INDEXED（`color_model = 1`，无调色盘）**

- 颜色层：不设 `RGB_PLT`。每像素由 R、G、B 三个 `color_depth` 位样本（1–16，MSB-first）组成，按 3.4 打包，`raw_size = H × ceil(W × 3 × color_depth / 8)`，再由该层方案编码。
- alpha 层：不设 `ALF_PLT`。`alpha_depth = 0` 时无 alpha 层；否则每像素一个 `alpha_depth` 位样本，按 3.1 打包，`raw_size = H × ceil(W × alpha_depth / 8)`。
- `color_format`/`alpha_format` 必须为 0，两个调色盘块必须省略（见 5.4）。

> 模型选择只影响像素表示与调色盘有无，不改变两层独立压缩架构与合成语义（2.3）。索引色模式适合颜色数有限、需精确控制少量颜色/alpha 等级的 UI 图像；非索引色模式省去调色盘开销，适合颜色多到无法有效索引化的图像。

### 2.3 像素重构与合成语义

**扫描线顺序**：自上而下（第 0 行为顶行）、行内自左向右（第 0 列为最左列）。

**数值归一化**：分量换算到 `[0,1]`：`v / (2^d − 1)`（d 为分量位深）；`F16`/`F32` 直接取值；灰度项 `R=G=B=L`。

**单像素重构** `(x, y)`：

```text
if color_model == INDEXED:
    c = (color_depth > 0) ? RGB_LYR 解包得到的颜色索引 : 0
    C = RGB_PLT[c] = (R, G, B[, A_color])
else:                              # 非索引色模式
    (R, G, B) = RGB_LYR 按 3.4 解包得到的三通道
    C = (R, G, B)                   # 非索引色模式颜色项不含 A

if color_model == INDEXED and alpha_depth > 0:
    a = ALF_LYR 解包得到的 alpha 索引；A = ALF_PLT[a]
elif color_model == NON_INDEXED and alpha_depth > 0:
    A = ALF_LYR 解包得到的 alpha 样本 / (2^alpha_depth − 1)
else:                              # alpha_depth = 0，两模型通用
    A = (color_format 含 A ? A_color : 1.0)    # 仅 INDEXED 可能含 A_color
```

- 无 alpha 通道（`alpha_depth = 0`）时最终 alpha 恒为 `1.0`；仅 INDEXED 且 `color_format` 自带 A 时取 `A_color`。`flags.HAS_ALPHA = 0` 除非 `bit5 = 1`（联合盘下虽有 `alpha_depth = 0` 但仍有 alpha 信息，此时 `HAS_ALPHA = 1`）。
- 零位深颜色（仅 INDEXED）：`color_depth = 0` 时调色盘仅 1 项、`RGB_LYR` 省略、所有像素 `c = 0`、`color_scheme_id` 必须为 `0x00`。非索引色模式不允许 `color_depth = 0`。
- 规范表示是 **straight（非预乘）RGB + 独立 alpha**。
- 若 `flags.bit2 = PREMULTIPLIED_HINT = 1`（仅 INDEXED），`RGB_PLT` 项的 RGB 已按其自身 `A_color` 预乘，解码端必须（MUST）先反预乘：`R_s = R/A_color` 等；`A_color = 0` 视为透明黑。非索引色模式该位必须为 0。
- INDEXED 且 `color_format` 自带 alpha 且 `alpha_depth > 0` 时，以 alpha 层的值为最终 A，颜色项自带 alpha 仅参与反预乘。
- 索引 `c`/`a` 越界（≥ 实际项数 `N`）为致命错误；非索引色模式解包值天然落在位深范围内（见 12）。

**与背景合成**：`out = C_s × A + B_g × (1 − A)`，`B_g` 取自 `bkgd` 块，缺省为白底或由应用层决定。

### 2.4 动画与多帧（v1.0 范围外）

v1.0 仅支持单帧静态图像。`flags.bit3` 预留为 `HAS_ANIMATION`，v1.0 必须为 0；未来可通过新增 `anim`/`fram` 等关键块扩展。`flags.bit4`（`COLOR_QUANTIZED`）自 Rev.19 起标记 INDEXED 颜色层的有损量化（见 4.3/7.1.3）。

---

## 3. 数据表示约定

### 3.1 位打包规则（Bit Packing）

INDEXED 各层的索引，以及非索引色模式 alpha 层的样本，按扫描线打包为字节（非索引色颜色层的三通道按 3.4）：

1. 索引按行内从左到右排列。
2. 每个索引占 `depth` 位，**高位在前（MSB-first）**依次填入字节流。
3. 行末不足 1 字节时剩余低位必须（MUST）补 0。
4. 每行独立打包，不跨行共享位。

每行字节数 `row_bytes = ceil(W × d / 8)`。例：`W = 3, d = 3`，序列 `[5,2,7]` → `101 010 111` → 补零 `10101011 10000000` → `0xAB 0x80`。

### 3.2 扫描线滤波（Filtering）

打包后的每行字节在送入压缩流水线前，**可以（MAY）**先逐行滤波以提高压缩率。滤波方式由各层 LayerData 的 `filter_method` 指定（见 7.1.4），颜色层与 alpha 层可不同。滤波器按字节独立运算，与 PNG 一致。设当前行滤波前字节为 `x`，左侧/上方/左上滤波前原始字节为 `a`/`b`/`c`（行首或首行为 0），滤波后字节为 `f`：

| 方法 ID | 名称 | 公式 |
| --- | --- | --- |
| 0 | None | `f = x` |
| 1 | Sub | `f = x − a` |
| 2 | Up | `f = x − b` |
| 3 | Average | `f = x − floor((a + b) / 2)` |
| 4 | Paeth | `f = x − Paeth(a, b, c)` |

所有减法按字节模 256。Paeth 预测器：令 `p = a + b − c`，`pa = |p − a|`、`pb = |p − b|`、`pc = |p − c|`；若 `pa ≤ pb` 且 `pa ≤ pc` 取 `a`，否则若 `pb ≤ pc` 取 `b`，否则取 `c`。编码端预测器取自原始（尚未滤波）数据；解码端逆运算时 `a`/`b`/`c` 取自已重建字节。

> 滤波作用于打包后的字节，不改变 `raw_size`。参考编码器对本规格方案统一使用 None(0)，不向调用方暴露该选项；`filter_method` 字段与 0–4 的解码支持仍保留。ID 5–255 保留，解码器遇到必须（MUST）报错。

### 3.3 原始层数据（Raw Layer Data）

一层经「打包 + 滤波」后的字节序列称为**原始数据（raw data）**，`raw_size` 即压缩流水线的输入长度。限于 `interlace_method = 0`：

| 模型 / 层 | `raw_size` 公式 |
| --- | --- |
| INDEXED 颜色层 | `H × ceil(W × color_depth / 8)` |
| INDEXED alpha 层 | `H × ceil(W × alpha_depth / 8)` |
| 非索引色颜色层（3 通道，见 3.4） | `H × ceil(W × 3 × color_depth / 8)` |
| 非索引色 alpha 层（单样本） | `H × ceil(W × alpha_depth / 8)` |

> `filter_method` 不改变 `raw_size`（保长运算）。非零 `interlace_method` 在 v1.0 未定义，解码器遇到必须（MUST）报错。

### 3.4 非索引色模式的样本打包（`color_model = 1`）

每像素由 R、G、B 三个 `color_depth` 位样本组成，按扫描线 MSB-first 打包：

1. 行内从左到右；每像素依次写 R、G、B 三个样本，各占 `color_depth` 位。
2. 样本值 `v ∈ [0, 2^color_depth − 1]` 以无符号整数写入；`color_depth = 8` 时退化为标准 RGB8 字节流。
3. 行末不足 1 字节补 0；各行独立打包。
4. `color_row_bytes = ceil(W × 3 × color_depth / 8)`，整层 `raw_size = H × color_row_bytes`。

例：`W = 2, color_depth = 8`，像素 `(255,0,0)` 与 `(0,128,255)` → `FF 00 00 00 80 FF`。alpha 层只有 1 通道，复用 3.1（`depth = alpha_depth`）。解码端按同一顺序解包：读满 R、G、B 三个样本再进入下一像素，不得把三通道误当作三个连续像素（校验项 #14）。

---

## 4. 文件签名与头字段

### 4.1 文件签名（Signature）

文件最开始的 9 字节固定为：

| 字节序号 | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 值(hex) | A5 | 56 | 41 | 44 | 47 | 0D | 0A | 1A | 0A |
| 含义 | 非 ASCII 高位字节 | 'V' | 'A' | 'D' | 'G' | CR | LF | SUB | LF |

即 `A5 56 41 44 47 0D 0A 1A 0A`，解码端必须（MUST）完整校验。

首字节选 `0xA5`（`1010 0101b`）是独立设计决策：它是非 ASCII 高位字节，可避免文件被误判为文本或在文本模式传输中损坏；数值上远离 PNG 的 `0x89`，且未被主流图像/通用文件格式占用，可唯一标识 VADG。尾序列 `0D 0A 1A 0A` 是通用的文本转换/截断检测码（CRLF 检测文本模式转换、`0x1A` 检测 DOS 文本截断），不承担格式标识作用。

### 4.2 头字段（Header fields）

签名之后 27 字节为头字段。下表给出**文件绝对偏移**（从文件第 0 字节起计），是实现阶段的权威依据：

| 绝对偏移 | 大小 | 字段 | 类型 | 含义与取值 |
| --- | --- | --- | --- | --- |
| 0 | 9 | `signature` | byte[9] | 文件签名，见 4.1 |
| 9 | 1 | `version_major` | u8 | 主版本号，v1.0/v1.1 为 `1`；变更表示不兼容格式改变 |
| 10 | 1 | `version_minor` | u8 | 次版本号：`0` = v1.0 传统 LayerData；`1` = v1.1 紧凑 LayerData。v1.1 解码端必须同时支持 `0`/`1` |
| 11 | 2 | `header_size` | u16 | 文件头总长度。v1.0/v1.1 必须为 `36`（签名 9 + 头字段 27）；值 `≥ 52` 表示旧版 52 字节头（兼容读取，见下） |
| 13 | 1 | `color_depth` | u8 | INDEXED：颜色索引位深 `0..16`（`N ≤ 2^color_depth`，依据见附录 G）；NON_INDEXED：每颜色通道样本位深 `1..16`（0 非法） |
| 14 | 1 | `alpha_depth` | u8 | INDEXED：alpha 索引位深 `0..16`；NON_INDEXED：每 alpha 样本位深 `1..16`。两模型下 `0` 均表示无独立 alpha 通道（见 5.3/5.4） |
| 15 | 1 | `color_format` | u8 | 颜色调色盘每项编码格式，见 5.1。INDEXED 下取值；非索引色模式必须为 `0` |
| 16 | 1 | `alpha_format` | u8 | alpha 调色盘每项编码格式，见 5.2。INDEXED 下取值；非索引色模式必须为 `0` |
| 17 | 1 | `interlace_method` | u8 | v1.0 必须为 `0`（非隔行）；其他值保留且解码器必须报错 |
| 18 | 2 | `flags` | u16 | 标志位，见 4.3 |
| 20 | 4 | `width` | u32 | 图像宽度（像素），`1..0xFFFFFFFF` |
| 24 | 4 | `height` | u32 | 图像高度（像素），`1..0xFFFFFFFF` |
| 28 | 1 | `color_scheme_id` | u8 | 颜色层方案编号，见 8.1。`0x00`(S0) 默认、`0x08`(S8，仅 INDEXED 各层)、`0xFF`(CUSTOM)；`0x04`(S4) 自 Rev.27 起永久退役、不得复用 |
| 29 | 1 | `alpha_scheme_id` | u8 | alpha 层方案编号，取值表与约束同颜色层；`alpha_depth = 0` 时必须为 `0x00` |
| 30 | 1 | `color_model` | u8 | 是否为索引色模式：`0x00` = 是（INDEXED，默认）；`0x01` = 否（NON_INDEXED）。其他值非法 |
| 31 | 1 | `reserved` | byte[1] | 保留字段，v1.0 必须为 `0` |
| 32 | 4 | `header_crc32` | u32 | 头部校验，覆盖偏移 `0..31`（32 字节），算法见 6.6 |

> **头部自描述性**：读完 36 字节头即可确定——`color_model` → 调色盘有无与位深语义；`alpha_depth` → alpha 有无；两个 `*_scheme_id` → 各层流水线。调色盘实际项数不入头，而在读块时由 `chunk_length / B` 推导（见 5.0）。据此可在读取块之前确定应期待哪些关键块（见 6.3、8.1.1）。
>
> **旧版头兼容**：Rev.23 之前的文件头为 52 字节（偏移 28/36 各有一个 u64 `*_palette_count`，方案编号在 44/45、`color_model` 在 46、`reserved` 在 47，CRC 覆盖 `0..47`）。v1.0 解码端应当（SHOULD）按 `header_size ≥ 52` 识别并读取，数据块从偏移 52 开始；旧头两个 count 字段一律忽略。编码端不得（MUST NOT）再写出 52 字节头。旧头是精简前曾短暂使用的布局，规格尚未正式发布，不视作长期兼容目标。
>
> 扫描线滤波 `filter_method` 位于每层 LayerData（见 7.1），与两个 `*_scheme_id` 相互独立。

### 4.3 标志位 `flags`（u16）

| 位 | 名称 | 含义 |
| --- | --- | --- |
| bit0 | `LAYER_ORDER` | 两组关键块的存储顺序：`0`（默认）= 颜色组在前；`1` = alpha 组在前。见 6.3 |
| bit1 | `HAS_ALPHA` | 图像含 alpha 信息：独立盘模式下等价于 `alpha_depth > 0`；联合盘模式下 `alpha_depth = 0` 但必须为 1（alpha 来自表项 A）。见 2.3 |
| bit2 | `PREMULTIPLIED_HINT` | INDEXED 下颜色盘项 RGB 是否已按其自身 alpha 预乘（见 2.3）；非索引色模式必须为 0 |
| bit3 | `HAS_ANIMATION` | 预留多帧动画，v1.0 必须为 0（见 2.4） |
| bit4 | `COLOR_QUANTIZED` | INDEXED 颜色盘经有损量化，提示颜色层有损（见 7.1.3）；非索引色模式必须为 0。Rev.19 新增 |
| bit5 | `JOINT_PALETTE` | 联合 RGBA 调色盘（Rev.24）：仅 INDEXED 合法；`RGB_PLT` 每项带 A、`alpha_depth = 0`、无 alpha 组块，颜色层可为 S8。见 5.1、10、11 |
| bit6–15 | 保留 | 必须为 0 |

### 4.4 头部完整性

`header_crc32` 使用与块相同的 CRC-32（见 6.6），计算对象为偏移 `0..31` 的 32 字节（含签名与除该 CRC 字段外的全部头字段）。解码端必须（MUST）校验，不匹配报致命错误。旧版 52 字节头按偏移 `0..47` 计算（见 4.2）。

---

## 5. 调色盘

仅 `color_model = 0`（INDEXED）使用调色盘：颜色盘（`RGB_PLT`）与 alpha 盘（`ALF_PLT`）相互独立，各存实际取值，像素层存指向调色盘的索引。二者分离使位深可独立变化。`color_model = 1` 完全不使用调色盘（见 5.4）。

### 5.0 调色盘通用存储规则

设某盘索引位深为 `d`（`color_depth` 或 `alpha_depth`），每项字节数为 `B`（由格式枚举决定）：

```text
B           = 由 color_format / alpha_format 决定（见 5.1 / 5.2）
N           = chunk_length / B      ← 从调色盘块长推导，不写进头
调色盘总字节 = N × B = chunk_length
第 i 项偏移  = i × B                （0 ≤ i < N）
```

项数与位深关系（Rev.23 起）：位深 `d` 给出可寻址上限 `2^d`，**实际项数 `N` 允许小于该上限且不必是 2 的幂**。解码端校验（不满足即致命错误，见 #7/#13）：

```text
RGB_PLT:  1 ≤ N ≤ 2^color_depth  且  d(N, false) == color_depth
ALF_PLT:  1 ≤ N ≤ 2^alpha_depth  且  d(N, true)  == alpha_depth
其中 d(n, layerExists) = n ≤ 1 ? (layerExists ? 1 : 0) : ceil(log2(n))
```

即颜色盘 `N = 1` 对应 `color_depth = 0`；其余情况位深必须（MUST）正好是能寻址 `N` 项的最小位深 `ceil(log2 N)`，如 `N = 5` 必须配 `d = 3`。这样既不补齐到 `2^d`，又使头与块长自描述、无冗余项数字段。

约束要点：

- 各项在对应块（恒为单块）中连续存放，无分隔、填充、额外头部或重复补齐项。
- `chunk_length` 必须（MUST）严格等于 `N × B` 且能被 `B` 整除。
- 调色盘大小只由 `N × B` 决定，与图像宽高无关。
- 多字节通道（如 `RGB16`、`U16`）按大端序存放；索引 `i` 的有效范围 `0..N−1`（而非 `0..2^d−1`）。

**容量上限**：`color_depth`/`alpha_depth` 上限均为 16bit，故单盘最大 `2^16 × B`。即使最大格式 `RGBA16`（B=8）也仅 `65,536 × 8 = 524,288 B`（512 KiB），远小于单块 `u32` 长度上限 `0x7FFFFFFF`。**因此调色盘恒为单块，永不触发 6.5 的分段机制。** 例：`RGB8` 256 色 = 768 B；`RGBA16` 满盘 = 512 KiB。编码器应当（SHOULD）选择满足需求的最小位深（上限依据见附录 G）。

### 5.1 颜色调色盘（RGB_PLT）

- 实际项数 `N_color = chunk_length / B`，按 5.0 的 `d(N, false) == color_depth` 校验，允许非 2 的幂。
- **联合盘模式（`bit5 = 1`）**：每项携带最终 alpha，故 `color_format` 必须为 `1`(RGBA8)、`3`(BGRA8) 或 `7`(RGBA16)；`alpha_depth = 0`，`ALF_PLT`/`ALF_LYR` 必须缺席，颜色索引即联合索引，alpha 取表项 A（必要时按 `bit2` 反预乘）。编码端按实际出现的 `(RGB, α)` 组合建稀疏盘，`N = 组合数`、`color_depth = ceil(log2 N)`。参考编码器在内存中同时生成双层独立盘与联合盘两个完整候选，按文件字节数择小保存（见 10）。
- 每项字节数 `B` 由 `color_format` 决定：

| `color_format` | 名称 | B | 通道布局（大端序） |
| --- | --- | --- | --- |
| 0 | `RGB8` | 3 | R(u8), G(u8), B(u8) |
| 1 | `RGBA8` | 4 | R, G, B, A（A 为该颜色自带 alpha，见 2.3） |
| 2 | `BGR8` | 3 | B, G, R |
| 3 | `BGRA8` | 4 | B, G, R, A |
| 4 | `GRAY8` | 1 | 灰度 L(u8)，解码时 R=G=B=L |
| 5 | `GRAY16` | 2 | 灰度 L(u16) |
| 6 | `RGB16` | 6 | R(u16), G(u16), B(u16) |
| 7 | `RGBA16` | 8 | R(u16), G(u16), B(u16), A(u16) |
| 8–127 | 保留 | — | 未来标准化格式 |
| 128–255 | 私有/实验 | — | 实现自定义，需双方约定 |

> `color_depth` 是**索引位深**（决定项数），与 `color_format` 的每通道位深（8/16）是两个独立维度。例：`color_depth=8, color_format=RGB8` 表示 256 个索引、每项 3 个 8bit 通道。

### 5.2 alpha 调色盘（ALF_PLT）

- 实际项数 `N_alpha = chunk_length / B`，按 5.0 的 `d(N, true) == alpha_depth` 校验，允许非 2 的幂。
- 每项字节数 `B` 由 `alpha_format` 决定，多字节数值按大端序：

| `alpha_format` | 名称 | B | 取值与含义 |
| --- | --- | --- | --- |
| 0 | `U16` | 2 | 线性 alpha，`0` = 完全透明，`65535` = 完全不透明 |
| 1 | `U8` | 1 | `0..255`，解码时按 `×257` 映射到 16 位 |
| 2 | `F16` | 2 | IEEE 754 半精度浮点，`0.0..1.0` |
| 3 | `F32` | 4 | IEEE 754 单精度浮点，`0.0..1.0` |
| 4–127 | 保留 | — | 未来标准化 |
| 128–255 | 私有/实验 | — | 实现自定义 |

### 5.3 0 位深特殊语义

| 情况 | 语义 |
| --- | --- |
| `color_depth = 0`（仅 INDEXED） | 颜色盘只有 1 项（`2^0 = 1`），整幅为单一颜色；`RGB_LYR` 必须省略、`color_scheme_id` 必须为 `0x00`、所有像素索引隐式取 0。`RGB_PLT` 仍写 1 项（1 × B 字节）。非索引色模式不允许 0 |
| `alpha_depth = 0` | 图像不含独立 alpha 通道。此时 `ALF_PLT` 与 `ALF_LYR` **必须同时省略**（不是仅省略 `ALF_LYR`）；最终 alpha 取 `1.0`，若 `color_format` 自带 A 则取 `A_color`（见 2.3）。此时不存在 alpha 调色盘开销 |

### 5.4 非索引色模式：无调色盘约束

`color_model = 1` 时，文件不得（MUST NOT）出现 `RGB_PLT`（`0x00`）与 `ALF_PLT`（`0x02`）块，出现即致命错误（#13/#27）。头字段须满足：

| 头字段 | 非索引色模式取值 | 理由 |
| --- | --- | --- |
| `color_depth` | `1..16`（每通道样本位深） | 0 非法（无"单一颜色"语义） |
| `alpha_depth` | `0` 或 `1..16` | 0 = 无 alpha 层 |
| `color_format` | 必须 `0` | 通道布局固定为 R,G,B（见 3.4） |
| `alpha_format` | 必须 `0` | alpha 按 `alpha_depth` 位整数归一化 |
| `flags.bit2` | 必须 `0` | 无 `A_color`，不存在预乘 |
| `color_scheme_id` | `S0` 或 `CUSTOM` | `S8` 依赖调色盘，禁用（见 8.1.1） |
| `alpha_scheme_id` | `S0` 或 `CUSTOM`；`alpha_depth=0` 时强制 `S0` | 同上 |

**空间权衡**：相比 INDEXED 下 `color_depth=8/RGB8` 的 768 B 颜色盘与 `alpha_depth=8/U8` 的 256 B alpha 盘，非索引色模式省去这 1,024 B 及两个块的 9 B 头部/CRC 开销；代价是像素数据由 1 字节/像素索引变为 3 字节/像素样本。编码端应当（SHOULD）在色数较多（索引位深 ≥ 8 且调色盘接近填满）时优先选 NON_INDEXED。

---

## 6. 块（Chunk）结构

块结构借鉴 PNG 的「长度 + 类型 + 数据 + CRC」四段式，便于流式解析与错误检测。与 PNG 的 4 字节 ASCII 类型不同，VADG 用 **1 字节 `chunk_id`**，每块节省 3 字节；助记名仅供文档阅读，文件中不出现。

### 6.1 通用块格式

| 块内偏移 | 大小 | 字段 | 类型 | 说明 |
| --- | --- | --- | --- | --- |
| 0 | 4 | `chunk_length` | u32 | `chunk_data` 字节长度（不含自身三段）；上限 `0x7FFFFFFF`。超大图层用 6.5 分段 |
| 4 | 1 | `chunk_id` | u8 | 块类型编号，见 6.2；`0x00..0x7F` 关键、`0x80..0xFF` 辅助 |
| 5 | `chunk_length` | `chunk_data` | byte[] | 块负载 |
| 5 + `chunk_length` | 4 | `crc` | u32 | CRC32，覆盖 `chunk_id`（1 字节）与 `chunk_data` 的拼接 |

块头开销（长度 + 类型 + CRC）= **9 字节**（PNG 为 12）。解码端按 `chunk_length` 跳过数据后读 4 字节 CRC。

### 6.2 块类型表

`chunk_id` 按值域分为关键块（`0x00..0x7F`）与辅助块（`0x80..0xFF`）。

| `chunk_id` | 助记名 | 名称 | 类别 | 是否必需 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `0x00` | `RGB_PLT` | 颜色调色盘 | 关键 | 条件必需 | 仅 INDEXED 始终必需（含 `color_depth=0` 的 1 项）；非索引色模式必须省略。见 5.1/5.4 |
| `0x01` | `RGB_LYR` | 颜色层 | 关键 | 条件必需 | LayerData，见 7。INDEXED `color_depth>0` 时必需、`=0` 时省略；非索引色模式始终必需 |
| `0x02` | `ALF_PLT` | alpha 调色盘 | 关键 | 条件必需 | 仅 INDEXED 且 `alpha_depth>0` 时必需；非索引色模式恒省略。见 5.2/5.3 |
| `0x03` | `ALF_LYR` | alpha 层 | 关键 | 条件必需 | LayerData；`alpha_depth>0` 时必需（两模型通用） |
| `0x04` | `IEND` | 结束块 | 关键 | 必需 | `chunk_length = 0`，无数据 |
| `0x05`–`0x7F` | — | 保留（官方） | 关键 | — | 未来分配；解码器遇未知者按致命错误处理 |
| `0x80` | `cspc` | 颜色空间 | 辅助 | 可选 | 见 9.4 |
| `0x81` | `iccp` | ICC 特性文件 | 辅助 | 可选 | 见 9.5 |
| `0x82` | `gama` | 伽马 | 辅助 | 可选 | 见 9.6 |
| `0x83` | `phys` | 物理尺寸 | 辅助 | 可选 | 见 9.7 |
| `0x84` | `bkgd` | 背景色 | 辅助 | 可选 | 见 9.8 |
| `0x85` | `ornt` | 方向 | 辅助 | 可选 | 见 9.9 |
| `0x86` | `time` | 时间 | 辅助 | 可选 | 见 9.10 |
| `0x87` | `meta` | 元数据 | 辅助 | 可选 | 键值对文本，可多次，见 9.1 |
| `0x88` | `comp` | 共享字典 | 辅助 | 可选 | v1.0 无算法引用，保留编号，见 9.2 |
| `0x89` | `extd` | 扩展块 | 辅助 | 可选 | 见 9.3 |
| `0x8A`–`0xFF` | — | 保留（辅助） | 辅助 | — | 未来或私有辅助块；未知者可安全跳过 |

### 6.3 块顺序约束

关键块构成两个"组"，组内成员由 `color_model` 决定：

| 模型 | 颜色组 | alpha 组（`alpha_depth>0` 时存在） |
| --- | --- | --- |
| INDEXED (`0`) | `RGB_PLT` + `RGB_LYR*` | `ALF_PLT` + `ALF_LYR*` |
| NON_INDEXED (`1`) | `RGB_LYR*`（无调色盘） | `ALF_LYR*`（无调色盘） |

（`*` 表示图层可多段；INDEXED 调色盘恒为单块。）两组先后由 `flags.bit0` 指定。解码端必须（MUST）按以下规则校验：

1. 头之后第一个关键块必须为当前顺序首组的首块：INDEXED 下为调色盘（`bit0=0` 时 `RGB_PLT`；`bit0=1` 且有 alpha 时 `ALF_PLT`），非索引色模式下为图层。
2. 组内调色盘若存在则必须紧跟其图层。完整顺序：
   - INDEXED，`bit0 = 0`：`RGB_PLT` → `RGB_LYR*` → `ALF_PLT` → `ALF_LYR*`
   - INDEXED，`bit0 = 1`：`ALF_PLT` → `ALF_LYR*` → `RGB_PLT` → `RGB_LYR*`
   - NON_INDEXED，`bit0 = 0`：`RGB_LYR*` → `ALF_LYR*`
   - NON_INDEXED，`bit0 = 1`：`ALF_LYR*` → `RGB_LYR*`
3. `alpha_depth = 0` 时 alpha 组整体省略；INDEXED 且 `color_depth = 0` 时写 `RGB_PLT` 但不写 `RGB_LYR`。仅单组存在时 `bit0` 不影响布局。非索引色模式下任何调色盘块均不得出现。
4. 影响色彩解释的辅助块（`cspc`/`iccp`/`gama`/`bkgd`）应当（SHOULD）位于 `RGB_LYR` 之前；其余辅助块可在关键块之后、`IEND` 之前。
5. 若未来扩展引用 `comp` 块，该块必须（MUST）在引用它的图层之前（v1.0 不触发）。
6. `IEND` 必须是最后一个块，其后不得再有数据。

违反上述顺序的文件视为不合规。

### 6.4 关键块与辅助块、未知块处理

VADG 用 `chunk_id` 值域分区替代 PNG 的大小写惯例（等价且解析更快）：

- `0x00`–`0x7F`（最高位 0）= **关键块**：解码器必须理解并正确处理。
- `0x80`–`0xFF`（最高位 1）= **辅助块**：解码器可安全忽略而不影响基本内容还原。

处理规则：

1. 已知关键块必须按本规格解析；缺失或错误按致命错误处理。
2. 未知关键块（`chunk_id ≤ 0x7F` 且不在 6.2 表中）必须（MUST）报错——该特性影响图像正确性，无法安全跳过。
3. 辅助块（`chunk_id ≥ 0x80`，已知或未知）应当（SHOULD）跳过内容（仍可校验 CRC）；未知辅助块不得导致解码失败。
4. 值域分区使解码器仅凭最高位即可判断未知块能否跳过，这是编号制替代 PNG 大小写惯例的核心收益。

### 6.5 分段块拼接（解决大容量数据）

单块 `chunk_length` 上限 `0x7FFFFFFF`。当图层（`RGB_LYR`/`ALF_LYR`）逻辑数据体超过该值时必须（MUST）分段：

1. 将逻辑体按任意长度切分为若干段，每段封装为**同类型**块。
2. 这些块必须（MUST）在文件中连续出现（中间不得插入其他类型块）。
3. 解码端按出现顺序直接拼接各块 `chunk_data` 得到完整逻辑体。
4. 仅适用于 `RGB_LYR`/`ALF_LYR`；调色盘受 16bit 上限约束恒为单块，不参与分段。拼接结果整体按第 7 章解析。
5. 每段独立计算 CRC；拼接总长度不得超过实现对 `raw_size` 的安全上限（见 16）。

> 该机制类似 PNG 多 `IDAT`，既保留 u32 块长度约束，又解除超大图层数据限制。

### 6.6 CRC32

采用标准 CRC-32（IEEE 802.3）：多项式 `0xEDB88320`，初值 `0xFFFFFFFF`，结束异或 `0xFFFFFFFF`，与 PNG 完全一致。计算对象为 `chunk_id`（1 字节）+ `chunk_data` 的拼接；头部 CRC 计算对象见 4.4。解码端必须（MUST）校验关键块与头部 CRC；辅助块 CRC 不匹配时可以（MAY）忽略该块并记警告。

---

## 7. 图层数据（RGB_LYR / ALF_LYR）

### 7.1 LayerData 结构

`RGB_LYR`/`ALF_LYR` 的 `chunk_data`（若分段则为拼接后的逻辑体）采用 **LayerData** 结构，多字节字段按大端序。布局由 `version_minor` 决定（`0` = 传统，`1` = 紧凑；旧 52 字节头恒为传统）。

#### 7.1.1 v1.1 紧凑布局（推荐写出）

| 顺序 | 大小 | 字段 | 类型 | 说明 |
| --- | --- | --- | --- | --- |
| 1 | 4 | `raw_size` | u32 | 该层原始数据（打包 + 滤波后）字节数。实现上限 ≤1 GiB，u32 足够；逻辑总长仍受 6.5 分段约束 |
| 2 | 1 | `filter_method` | u8 | 该层扫描线滤波方法，见 7.1.4，取值 `0..4` |
| 3 | 变长 | `stages` | Stage[] | **仅 `scheme_id = 0xFF`（CUSTOM）写入**：先写 1 字节 `stage_count`，再写各 Stage（`compressed_size` 为 u32）。官方方案不写此段 |
| 4 | 变长 | `final_blob` | byte[] | 最后阶段输出；S0 时长度等于 `raw_size` |

官方方案的 Stage 流水线由头字段按 8.1 推导：`S0` 为空；`S8` 为 `ALPHA_PLANE_CTX`（`0x08`），参数固定 `[1,0,0,0]`。推导出的 Stage 其 `compressed_size` 等于 `final_blob` 长度。解码端从方案推导 Stage 后按 7.3 逆序解压，用 `raw_size` 校验最终输出长度。编码端不得（MUST NOT）在 v1.1 官方方案层写入 Stage 描述符或 `compression_ratio`。

#### 7.1.2 v1.0 传统布局（兼容读取）

| 顺序 | 大小 | 字段 | 类型 | 说明 |
| --- | --- | --- | --- | --- |
| 1 | 8 | `raw_size` | u64 | 该层原始数据字节数 |
| 2 | 2 | `compression_ratio` | u16 | 信息性提示，Q8.8；不得用于长度计算。v1.1 已删除 |
| 3 | 1 | `filter_method` | u8 | 同 v1.1 |
| 4 | 1 | `stage_count` | u8 | Stage 个数，`0..255` |
| 5 | 变长 | `stages` | Stage[] | `stage_count` 个描述符，`compressed_size` 为 u64 |
| 6 | 变长 | `final_blob` | byte[] | 最后阶段输出 |

v1.0 的 `compression_ratio = clamp(round(raw_size × 256 / final_size), 0, 0xFFFF)`；解码端可以（MAY）用于内存预估或展示，但不得（MUST NOT）替代 `raw_size`/`compressed_size`。

#### 7.1.3 有损性判定

LayerData **不设独立有损标志位**。Rev.19 起所有注册算法均为无损，有损性只来自编码端调色盘量化，由 `flags.bit4`（`COLOR_QUANTIZED`）显式声明；该位只提示颜色层，alpha 层恒无损。官方方案与文件内 Stage 序列不一致时，Stage 序列不参与有损判定（v1.0 按 #25 记警告；v1.1 官方方案无文件内 Stage）；仅以 `flags.bit4` 为准。有损只用于应用层提示，不改变解码步骤。

#### 7.1.4 层滤波方法 `filter_method`（u8）

各层独立指定滤波方法（公式见 3.2）：

| 值 | 名称 | 说明 |
| --- | --- | --- |
| `0` | None | 不滤波。参考编码器统一使用；`S8` 必须为 `0` |
| `1`–`4` | Sub / Up / Average / Paeth | 与 PNG 相同的滤波公式 |
| `5`–`255` | 保留 | 解码器遇到必须（MUST）报致命错误 |

解码端须使用**本层**的 `filter_method` 逆滤波，不得沿用其他层的值。参考实现可将滤波 1–4 编为可选模块；关闭后仅支持 `0`。

### 7.2 阶段描述符（Stage）

Stage 用于 CUSTOM 自描述，以及 v1.0 传统布局的所有方案：

| 顺序 | 大小 | 字段 | 类型 | 说明 |
| --- | --- | --- | --- | --- |
| 1 | 1 | `algorithm_id` | u8 | 算法编号，见 8.8 |
| 2 | 2 | `params_len` | u16 | 算法参数字节数，`0..65535` |
| 3 | `params_len` | `params` | byte[] | 算法私有参数 |
| 4 | 4（v1.1 CUSTOM）/ 8（v1.0） | `compressed_size` | u32/u64 | 该阶段输出字节数 |

设第 `i` 阶段输出长度为 `compressed_size[i]`。`final_blob` 长度必须等于 `stages[stage_count−1].compressed_size`（有 Stage 时），否则等于 `raw_size`。v1.1 官方方案的 Stage 由头部推导，`compressed_size` 即 `final_blob` 长度，不单独写出。`compressed_size` 在 v1.1 收窄为 u32——分段逻辑总长虽不受单块 u32 限制，但实现上限为 1 GiB，u32 足够；v1.0 保留 u64 以读旧文件。

### 7.3 压缩流水线模型

```text
原始数据(raw_size) → [Stage 0] → compressed_size[0] → [Stage 1] → … → [Stage N-1] → final_blob
```

- 编码端：从原始数据开始依次执行各阶段压缩，记录每次输出长度，最终输出作为 `final_blob`。
- 解码端：从 `final_blob` 开始按**逆序**（N−1 到 0）执行逆运算，每步输出长度应符合 `compressed_size[i−1]`（最后一步等于 `raw_size`）。
- **无标记型阶段**：Rev.19 起所有注册算法的 Stage 都是真实可逆变换；有损量化在编码端调色盘构造阶段完成，由 `flags.bit4` 声明，不占 Stage 编号。

### 7.4 算法无关性要求

本规格不规定任何压缩算法的内部实现，只规定：①算法编号（`algorithm_id`）；②参数编码方式；③该阶段解压后的输出长度（由 `compressed_size`/`raw_size` 给定）。引入新算法时只需分配新编号并在注册表说明参数结构，无需改动文件整体结构，保证向后兼容。

---

## 8. 分层压缩方案（Per-layer Schemes）

压缩方案**按层独立指定**：头字段分别给出 `color_scheme_id`（偏移 28）与 `alpha_scheme_id`（偏移 29），各自规定该层的 Stage 流水线；`filter_method` 是各层 LayerData 的独立字段（见 7.1.4）。方案还隐含适用的表示模型与层。解码端读完头即可确定全部信息，无需先解析任何块。

### 8.1 分层方案注册表

两个头字段共用下表：

| ID | 名称 | Stage 流水线 | 适用模型 | 适用层 | 建议 filter | 有损 | 解码等级 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `0x00` | `S0` / `NONE` | 空（`final_blob = raw_data`） | 两模型 | 两层 | `0` | 否 | L1 |
| `0x08` | `S8` / `ALPHA_PLANE_CTX` | `ALPHA_PLANE_CTX`(`0x08`) | **仅 INDEXED** | alpha 层、`bit5=0` 独立 RGB 索引颜色层、`bit5=1` 联合盘颜色层 | 必须 `0` | 否 | L2 |
| `0xFF` | `CUSTOM` | 由该层 LayerData 的 `stages` 自描述 | 两模型 | 两层 | 任意 | 依实际 | 依实际 |

未列出的官方编号（`0x01`–`0x7F` 其他值及 `0x80`–`0xFE`）均无定义，其中 `0x04`（原 S4）与 `0x05`（原 CTX_ARITH）自 Rev.27 起**永久退役、不得复用**：编码器不得（MUST NOT）写出，解码器必须（MUST）按不支持处理（提示升级）。`S0` 是唯一只需 L1 解码器的方案。

#### 8.1.1 使用规则

- **默认值**：未显式指定时两个字段必须为 `0x00`（S0）；`color_model` 默认 `0x00`（INDEXED）。
- **模型与层约束**：
  - `S8` 不得（MUST NOT）用于非索引色模式；可用于 INDEXED 的 alpha 层、独立 RGB 索引颜色层（`bit5=0`）与联合 RGBA 盘颜色层（`bit5=1`）（#26/#27）。
  - 两模型下 `alpha_depth = 0` 时 alpha 组整体省略，`alpha_scheme_id` 必须为 `0x00`；联合盘属于该情况。
  - INDEXED 下 `color_depth = 0` 时 `RGB_LYR` 省略，`color_scheme_id` 必须为 `0x00`；非索引色模式 `color_depth` 必须 ≥ 1。
- **滤波**：`S8` 直接读取解包后的索引矩阵（alpha 索引 / 独立 RGB 索引 / 联合索引），该层 `filter_method` 必须为 `0`；参考编码器统一取 None(0)，格式仍允许 `0..4`。
- **有损性**：所有注册算法均无损；有损只来自 INDEXED 颜色层量化（见 8.4），由 `flags.bit4` 声明，与方案编号无关。
- **CUSTOM**：任一字段取 `0xFF` 时该层流水线完全由 LayerData 自描述；两字段可分别取 CUSTOM 与官方方案，互不牵连。

**头部自描述判定流程**（解码端在读块之前执行）：

```text
model             = color_model
has_color_palette = (model == INDEXED)              # 恒真（含 color_depth=0）
has_alpha         = (alpha_depth > 0)
has_alpha_palette = (model == INDEXED and has_alpha)
color_pipeline    = EXPAND_SCHEME(color_scheme_id)  # 8.1 查表
alpha_pipeline    = has_alpha ? EXPAND_SCHEME(alpha_scheme_id) : NONE
expected_chunks   = []                              # 按顺序追加：
if has_color_palette: expected_chunks.append(RGB_PLT)
if (model == NON_INDEXED or color_depth > 0): expected_chunks.append(RGB_LYR)
if has_alpha_palette: expected_chunks.append(ALF_PLT)
if has_alpha: expected_chunks.append(ALF_LYR)
```

#### 8.1.2 位深支持范围

位深语义随 `color_model` 变化（见 4.2、5.4）；算法处理按 3.1/3.4 打包后的字节流，不写死也不推导位深。

| 项 | INDEXED | 非索引色模式 |
| --- | --- | --- |
| `color_depth` | `0..16`（索引位深）；`0` 时颜色图层省略、方案强制 S0 | `1..16`（每通道样本位深）；颜色层恒存在 |
| `alpha_depth` | `0..16`（索引位深）；`0` 时 alpha 组省略 | `0..16`（每样本位深）；`0` 时 alpha 层省略 |

同一方案与模型内调节位深只改变数据宽度与取值范围，流水线无需改变。`S8` 的平面数 = 该层位深，内存按位深线性增长（仅 INDEXED）。调色盘量化是独立编码选项，不改变方案选择（见 8.4）。

### 8.2 通用方案 S0

| ID | 流水线 | 关键参数 | 特性 |
| --- | --- | --- | --- |
| `S0` | 无 | `stage_count = 0` | 零开销、零依赖；适合极小图、非索引色模式或需 L1 兼容 |

> `S4`/`CTX_ARITH` 自 Rev.27 起删除（编号 `0x04`/`0x05` 永久退役）。INDEXED 层改用 `S8`；非索引色模式仅剩 `S0` 与 `CUSTOM`。

### 8.3 位平面上下文方案 S8

| ID | 流水线 | 适用层 | 关键参数 | 特性 |
| --- | --- | --- | --- | --- |
| `S8` | `ALPHA_PLANE_CTX` | INDEXED 两层：alpha、独立 RGB 索引、`bit5=1` 联合盘颜色层 | 上下文半径、编码器（见 8.5） | 利用邻域位平面相关性，适合近二元 alpha + 抗锯齿边缘与稀疏索引矩阵 |

`S8` 直接作用于**解包后的索引矩阵**（原始用途为 alpha 索引；Rev.24 起用于联合盘联合索引；Rev.26 起用于独立 RGB 索引颜色层），故该层 `filter_method` 必须为 `0`；它不生成可供后续熵阶段继续压缩的低熵中间流，不得在其后追加阶段。联合模式下颜色层用 S8 时，`color_scheme_id = 0x08`、`alpha_scheme_id = 0x00`。

### 8.4 有损颜色量化（编码选项，非方案）

- 仅用于 INDEXED 颜色层，压低 UI 素材的颜色数；alpha 层恒无损。
- 目标色数 `N` 不必是 2 的幂：量化只输出真实聚类中心，不补齐重复项；令 `color_depth = ceil(log2(N))`、`RGB_PLT` 长度 = `N × B`，解码端按 5.0 校验位深与块长自洽（#7/#13）。量化前位深不入文件。
- 源色数超过 `N` 时输出有损，编码器必须（MUST）置 `flags.bit4 = 1`（见 4.3/7.1.3）。
- 该选项不占 Stage、不改变方案编号，S0/S8/CUSTOM 颜色层均可携带该标记。

### 8.5 `ALPHA_PLANE_CTX`（`0x08`）参数与行为

无损编码，输入为打包索引（`filter_method = 0`），输出为自适应二进制区间编码字节流。

**参数 `params`（固定 4 字节）：**

| 偏移 | 大小 | 字段 | 含义 |
| --- | --- | --- | --- |
| 0 | 1 | `context_radius` | `0` = 同平面左/上 2 邻域；`1` = 含左上/右上 4 邻域（默认） |
| 1 | 1 | `coder` | 历史兼容字段；参考编码器写 `0`，参考解码器忽略。本版本只定义自适应区间编码 |
| 2 | 2 | `reserved` | 必须为 `0` |

**行为**：把位深个索引拆为同等数量的位平面，按 MSB→LSB 逐平面编码。当前位的上下文由「同像素已解码的更高位平面取值」+「当前平面左、上（及可选左上、右上）已解码位」共同决定。解码端同序恢复并重组索引后按 3.1 打包，长度必为 `raw_size`。

### 8.6 已移除：`CTX_ARITH`（`0x05`）

`CTX_ARITH` 及其方案 `S4`（`0x04`）自 Rev.27 起从规格与参考实现删除，两编号永久退役、不得复用。解码端遇到 `color_scheme_id=0x04` / `alpha_scheme_id=0x04`，或 CUSTOM 层内 `algorithm_id=0x05`，均必须（MUST）按不支持处理。规格尚未正式发布，无需迁移路径。

### 8.7 方案特征对照

| ID | 模型 | 有损 | 适用数据 | 解码等级 |
| --- | --- | --- | --- | --- |
| `S0` | 两 | 否 | 极小、已规整、非索引色模式或需 L1 兼容 | L1 |
| `S8` | INDEXED | 否 | 近二元 / 抗锯齿 alpha 层；少色索引颜色层 | L2 |
| `CUSTOM` | 两 | 依实际 | 自定义流水线 | 依实际 |

> 不给出压缩倍数估计：UI 素材收益主要取决于颜色数与 alpha 边缘密度，实际值以完整文件字节数为准。

### 8.8 算法构建块注册表（实现参考）

`algorithm_id` 为 1 字节，官方区 `0x00..0x7F`、私有区 `0x80..0xFF`；本版本只注册一种官方构建块：

| `algorithm_id` | 算法名 | 参数约定（规范性） |
| --- | --- | --- |
| `0x08` | `ALPHA_PLANE_CTX` | 位平面 + 邻域上下文，仅用于 INDEXED 两层（alpha / 颜色）；`params` 固定 4B，见 8.5 |

未列出的官方编号无定义，解码端遇之必须（MUST）报错；`0x80`–`0xFF` 为私有/实验算法，由双方约定或 LayerData 自描述。`comp` 辅助块编号保留但 v1.0 无算法引用（见 9.2）。

### 8.9 场景推荐组合（非规范性）

以下为经验性建议，不写入文件、不构成格式要求；UI 素材推荐 INDEXED 模型。

| 组合 | 模型 | UI 场景 | 颜色层 | alpha 层 |
| --- | --- | --- | --- | --- |
| `R1` | INDEXED | 图标 / 贴图 / 精灵图（近二元 alpha + 抗锯齿边缘） | `S8`（filter 0） | `S8`（filter 0） |
| `R2` | INDEXED | 按钮 / 卡片 / 有渐变过渡的界面元素 | `S8`（filter 0） | `S8`（filter 0） |
| `R3` | INDEXED | 不透明 UI 素材 / 纯色底图 | `S8`（filter 0） | `S0`（`alpha_depth=0`） |
| `R4` | INDEXED | 极小图或需 L1 兼容 | `S0` | `S0` |
| `R5` | 非索引色模式 | 确需保留大量颜色的 UI 贴图（非常规选择） | `S0` | `S0` |

> UI 素材色数少，索引色模式通常更省字节；评估总体积须比较完整文件字节数。所有建议均以目标素材集实测为准。

### 8.10 压缩率与运行效率的权衡

- `S0` 依赖最少，L1 即可解码；`S8` 需 L2，含自适应区间编码，实现成本更高。
- INDEXED 每像素仅 `color_depth` 位但需附调色盘；非索引色模式每像素 3 样本但无调色盘。UI 素材色数少时 INDEXED 明显更优；非索引色模式目前只适合作为扩展占位。
- `S8` 对索引矩阵的空间相关性敏感：棋盘 / 阶梯 / 抗锯齿边缘收益最大；接近随机的高熵索引仅比 `S0` 略优或略差，但不会因方案切换产生质量损失。
- v1.1 已删除 `compression_ratio`；调色盘与 alpha 组省略带来的总体积收益须以完整文件字节数衡量。

---

## 9. 辅助块

以下块属辅助块；解码器忽略它们仍应能还原图像基本内容。所有多字节字段按大端序。

### 9.1 meta 块（元数据）

每项键值格式：

| 字段 | 大小 | 说明 |
| --- | --- | --- |
| `key_len` | u8 | 键名长度（1–255） |
| `key` | key_len | UTF-8 键名 |
| `compression_method` | u8 | `0` = 不压缩，`1` = DEFLATE（RFC 1951）压缩 `value` |
| `language_len` | u8 | 语言标签长度（可 0） |
| `language` | language_len | 语言标签（如 `zh-CN`、`en`） |
| `value_len` | u32 | 值长度（压缩后长度，若压缩） |
| `value` | value_len | UTF-8 值（或压缩字节流） |

建议键名：`Author`、`Software`、`Description`、`CreationTime`、`Copyright`。一个 `meta` 块可含多组键值（连续排列至块末尾）；解码端应忽略无法识别的键。

### 9.2 comp 块（共享字典）

v1.0 已移除 `DICTIONARY` 算法，本块不被任何官方算法引用，仅保留编号供未来扩展；解码端按普通辅助块跳过即可。遗留结构：`dict_id`(u32) + `dict_data`(剩余字节)。

### 9.3 extd 块（扩展块）

自定义扩展块。数据前 1 字节为子类型标识（u8），其后为自定义负载。解码端遇未知扩展应当（SHOULD）忽略而不报错。

### 9.4 cspc 块（颜色空间）

| 字段 | 大小 | 说明 |
| --- | --- | --- |
| `color_space` | u8 | `0`=sRGB（缺省），`1`=线性 RGB，`2`=Adobe RGB(1998)，`3`=Display P3，`4`=Rec.709，`5`=Rec.2020，`6`=由 `iccp` 定义，`7..127`=保留，`128..255`=私有 |
| `transfer` | u8 | `0`=按 color_space 隐含，`1`=线性，`2`=sRGB，`3`=伽马（见 `gama`），`4`=对数，`5..127`=保留 |
| `primaries` | u8 | `0`=按 color_space 隐含，`1`=BT.709，`2`=BT.2020，`3`=DCI-P3，`4..127`=保留 |
| `reserved` | u8 | `0` |

块长固定 4 字节。若 `color_space = 6`，文件中应当（SHOULD）存在 `iccp` 块。**v1.1 起**：值为全零（sRGB 默认）时编码端应当（SHOULD）省略整个 `cspc` 块（省 13 B/文件）；解码端遇缺失按 sRGB 默认处理，读到全零块仍合法。

### 9.5 iccp 块（ICC 特性文件）

`compression_method`(u8, `0`=未压缩 / `1`=DEFLATE) + `reserved`(u8[3], 0) + `profile_data`(剩余字节)。

### 9.6 gama 块（伽马）

块长固定 4 字节：`gamma` 为 u32 定点数，取值 = 实际伽马 × 100000（与 PNG gAMA 一致），例如 2.2 → `220000`。

### 9.7 phys 块（物理尺寸）

`ppu_x`(u32) + `ppu_y`(u32) + `unit`(u8, `0`=未知，此时 ppu 表示宽高比；`1`=米)。块长固定 9 字节，用于 DPI/打印尺寸与像素宽高比。

### 9.8 bkgd 块（背景色）

INDEXED：一个按 `color_format` 编码的颜色项（长度 = 5.1 的 B）；非索引色模式（`color_format=0`）：固定 3 字节 RGB8。作为透明像素合成时的建议背景色。

### 9.9 ornt 块（方向）

块长固定 1 字节，取 EXIF Orientation 1–8：

| 值 | 含义 | 值 | 含义 |
| --- | --- | --- | --- |
| 1 | 正常 | 5 | transpose（转置） |
| 2 | 水平镜像 | 6 | 旋转 90° 顺时针 |
| 3 | 旋转 180° | 7 | transverse |
| 4 | 垂直镜像 | 8 | 旋转 270° 顺时针 |

解码器应当（SHOULD）据此旋转/镜像后再呈现。

### 9.10 time 块（时间）

块长固定 7 字节：`year`(u16)、`month`(u8)、`day`(u8)、`hour`(u8)、`minute`(u8)、`second`(u8)，使用 UTC。

---

## 10. 编码流程（规范）

编码端必须（MUST）按以下步骤生成合规文件：

1. **选择表示模型**：`color_model = 0x00`（INDEXED，默认）或 `0x01`（非索引色模式）。UI 素材优先索引色模式；仅当色数多到无法有效索引化时才用非索引色模式。
2. **确定位深与格式**：INDEXED 选 `color_depth`(0–16)、`alpha_depth`(0–16)、`color_format`、`alpha_format`；非索引色模式选 `color_depth`(1–16)、`alpha_depth`(0–16)，且两个 format 为 0。若 INDEXED 颜色层用 `quantizeColors`，写入的 `color_depth` 必须是**量化后**位深并置 `flags.bit4 = 1`（见 8.4）。按需选辅助块。
3. **为每层选择方案**：从 8.1 分别选 `color_scheme_id` 与 `alpha_scheme_id`（默认均 `0x00`；UI 场景参考 8.9 的 `R1`–`R5`）。必须（MUST）满足模型适用性、0bit 强制 S0、S8 仅限 INDEXED 且滤波为 0（#26/#27）。`filter_method` 独立按 7.1.4 选择，参考编码器统一取 0。
   > **进阶机制（Rev.24，可选）**：INDEXED 且含 alpha、未用自定义调色盘/CUSTOM/预乘提示时，可先完成一次独立量化得到两组索引，再派生**联合 RGBA 候选**：按实际出现的 `(RGB, α)` 组合建稀疏盘（`N ≤ 65536`、`color_depth = ceil(log2 N)`，颜色层用 S8），在内存中完整写出两份文件并按字节数择小，相等时保留双层独立盘。两候选共享同一次量化结果，解码像素逐字节一致。自动编码器默认开启该机制，显式指定调色盘或方案的低层 API 保持双层行为。
4. **写签名与头**：9 字节签名 `A5 56 41 44 47 0D 0A 1A 0A`；27 字节头字段，`header_size=36`、`reserved`@31=0，多字节按大端序；写偏移 28/29 两个方案编号与偏移 30 的 `color_model`；置 `flags`：`bit0`（层顺序，默认 0）、`bit1=(alpha_depth>0 或 bit5=1)`、`bit2`（仅 INDEXED 预乘提示）、`bit3=0`、`bit4`（量化有损标记）、`bit5`（联合盘，仅 INDEXED）、`bit6..15=0`；写宽高；**不写调色盘项数字段**；计算并写 `header_crc32`（覆盖偏移 `0..31`）。
5. **写色彩类辅助块**：按需写 `iccp`/`gama`/`bkgd`/`phys`/`ornt`/`time`/`meta`/`comp`；`cspc` 仅在非默认色彩空间时写（全零 sRGB 默认块省略，见 9.4）。
6. **按模型与层顺序写两个组**（由 `flags.bit0` 决定顺序）：
   - **颜色组**：INDEXED 写 `RGB_PLT`（按 `color_format` 编码，≤512 KiB 单块，`color_depth=0` 时写 1 项），随后若 `color_depth>0` 生成 `RGB_LYR`；非索引色模式**不写调色盘**，始终生成 `RGB_LYR`。生成图层统一流程：a. 逐像素生成索引或 R/G/B 样本；b. 按 3.1/3.4 打包扫描线；c. 按该层 `filter_method` 逐行滤波（S8 必须为 0）；d. 得 `raw_data`、记录 `raw_size`；e. 按该层方案的 Stage 流水线压缩，记录 `compressed_size`，若量化则置 `bit4`（不占 Stage）；f. 按 7.1 组装 LayerData（v1.1 官方方案不写 Stage，CUSTOM 写 `stage_count` 与 Stage），超单块上限按 6.5 分段，计算 CRC。
   - **alpha 组**（若 `alpha_depth > 0`）：INDEXED 先写 `ALF_PLT`（按 `alpha_format` 编码，≤256 KiB 单块），非索引色模式不写调色盘；随后按上述 c–f 生成 `ALF_LYR`，流水线由 `alpha_scheme_id` 决定。所有官方 alpha 方案均无损。
7. **写剩余辅助块**：按需写 `meta`/`comp`/`extd` 等。
8. **写 IEND 块**：`chunk_id = 0x04`、`chunk_length = 0`，CRC 覆盖其 1 字节 `chunk_id`。
9. **输出**：写入 `.vadg` 文件。

---

## 11. 解码流程（规范）

解码端必须（MUST）按以下步骤解析：

1. **校验签名**：读前 9 字节，与 `A5 56 41 44 47 0D 0A 1A 0A` 逐字节比对；不符报错。
2. **读头字段**：按 `header_size` 决定布局——`=36` 时读其后 27 字节（CRC 覆盖 `0..31`，方案在 28/29、`color_model` 在 30）；`≥52` 时按旧版 52 字节头读取（CRC 覆盖 `0..47`，方案在 44/45、`color_model` 在 46，两个旧 count 忽略，见 4.2）。校验 `header_crc32`；若 `header_size` 大于所识别布局长度则额外跳过差值。按大端序解析，校验版本、`reserved`@31=0、宽高合法性、`interlace_method`；按 `color_model` 校验位深（INDEXED 两 depth ≤16；非索引色模式 `color_depth ≥1`、两 format=0、`bit2=0`）。调色盘项数留到读块时从块长推导（步骤 4）。
3. **从头部确定解码方案**（读块之前完成）：
   - 读 `color_model`（`0`=INDEXED、`1`=非索引色模式，其他致命错误），按 8.1.1 推导应出现的块集合（#29）。
   - 读两个 `*_scheme_id`：对本规格编号（`0x00`/`0x08`）按 8.1/8.2–8.5 调用，并必须（MUST）校验模型适用性、0bit 强制 S0、S8 仅限 INDEXED 且滤波为 0（不满足报致命错误，#26/#27）。可校验 Stage 序列与方案是否一致（不一致记警告，仍按文件内实际 Stage 解码）；其他官方编号一律致命错误（提示升级）；`0xFF`(CUSTOM) 按文件内 `stages` 通用解码。两字段独立判断，任一致命错误均中止。
   - 读 `flags.bit5`：为 `1` 时须为 INDEXED、`alpha_depth=0`、`alpha_scheme_id=0`、`color_format ∈ {1,3,7}` 且 `bit1=1`，否则致命错误（#30）；为 `0` 时按双层独立盘处理。
   - `bit3` 与 `bit6..15` 必须为 0；读 `bit0` 作为层顺序，按 6.3 校验关键块顺序。
4. **顺序读块**：读 `chunk_length`(u32) + `chunk_id`(u8) + 数据 + CRC(u32)，逐块校验 CRC（覆盖 `chunk_id || chunk_data`），按 6.4 依值域处理，按 6.5 拼接分段块：
   - 已知辅助块（`cspc`/`gama`/`iccp`/`bkgd`/`phys`/`ornt`/`time`/`meta`/`comp`）：读取保存；`cspc` 缺失按 sRGB 默认。
   - 调色盘块（`RGB_PLT`/`ALF_PLT`）：仅 INDEXED 合法；单块，校验长度能被 `B` 整除、`N = chunk_length / B` 满足 5.0 位深关系（≤512 KiB）；非索引色模式下出现即致命错误（#13/#27）。
   - 图层块（`RGB_LYR`/`ALF_LYR`）：按需拼接分段 → 解析 LayerData → 逆序解压 → 按本层 `filter_method` 逆滤波 → 按 `color_model` 解包为索引矩阵（INDEXED，3.1）或样本矩阵（非索引色颜色层按 3.4、alpha 层按 3.1）；按 7.1.3 判定有损性供提示。
   - 未知辅助块跳过；`IEND` 结束解析。
   - 实际出现的关键块集合与次序必须与步骤 3 推导的预期及 `bit0` 指定的组顺序一致（6.3、8.1.1）。
5. **合成像素**：按 2.3 重构每像素：联合盘（`bit5=1`）下颜色索引直接取 `RGB_PLT` 项，最终 alpha 取该项 A（若 `bit2=1` 先反预乘）；双层盘与普通 `alpha_depth=0` 文件规则不变。随后应用 `ornt`、`bkgd`、色彩空间转换后呈现。
6. **错误处理**：按第 12 章严重级别处理。

> **逆序解压细节**：从 `final_blob` 开始，对 `i = stage_count−1 … 0`，用 `stages[i].algorithm_id` 的逆算法与 `params[i]` 解压，校验输出长度等于 `i=0 ? raw_size : compressed_size[i−1]`。v1.1 官方方案的 Stage 由头部方案字段推导，无需从文件读取描述符。

---

## 12. 错误严重级别与恢复

| 级别 | 触发条件（示例） | 解码器行为 |
| --- | --- | --- |
| **致命（Fatal）** | 签名/头 CRC 不符；版本不支持；`color_model` 非法；`bit5=1` 却非 INDEXED / `alpha_depth>0` / `color_format` 无 A / `alpha_scheme_id≠0` / `bit1=0`（#30）；任一 `*_scheme_id` 为未定义官方编号或与模型/`bit5` 冲突；方案适用性冲突（S8 用于非索引色模式）、位深边界冲突（INDEXED `color_depth=0` 却非 S0、非索引色模式 `color_depth=0`）；非索引色模式两 format 非 0、`bit2=1` 或出现调色盘块；关键块缺失或 CRC 错误；未知关键块；关键块集合/顺序与 `color_model`/`alpha_depth`/`bit0` 推导不符；调色盘长度不能被 `B` 整除或项数与位深不符；索引越界（≥ 实际项数 `N`）；`alpha_depth=0` 却出现 alpha 图层或 `>0` 却缺失；`interlace_method` 非法；`filter_method>4`；S8 层 `filter_method≠0`；必需层解压失败或长度不符 | 必须（MUST）中止解码，不得输出错误图像 |
| **可恢复（Recoverable）** | `ALF_LYR` 层损坏或不支持其算法；颜色层正常 | 可退化为不透明图像输出，并告知用户 alpha 丢失 |
| **警告（Warning）** | 辅助块 CRC 错误；未知辅助块；`flags` 提示位与实际内容不一致；v1.0 `compression_ratio` 与实际长度明显不符；官方方案配置与文件内该层实际 Stage 序列不一致（按实际 Stage 解码） | 忽略该位/字段，继续解码，可记录日志 |

> 有损不是错误：有损性是合法属性，不触发上述任何级别；解码器正常还原并应当（SHOULD）按 7.1.3 向应用提示。

---

## 13. 参数校验清单

实现时必须（MUST）逐项校验（「致」=致命，「恢」=可恢复，「警」=警告）：

| # | 校验项 | 级别 | 参考 |
| --- | --- | --- | --- |
| 1 | 签名 9 字节完全匹配 | 致 | 4.1 |
| 2 | `header_crc32` 匹配 | 致 | 4.4 |
| 3 | `version_major=1`、`version_minor ∈ {0,1}`（0=传统，1=紧凑） | 致 | 4.2/7.1 |
| 4 | `header_size ∈ {36} ∪ [52,∞)`，`reserved`(1B) 全为 0 | 致 | 4.2 |
| 5 | `width ≥ 1`、`height ≥ 1`；各层 `raw_size` 按 3.3 公式以 64 位计算不溢出、不超限 | 致 | 4.2/3.3/16 |
| 6 | `color_model ∈ {0,1}`；INDEXED 下两 depth ≤16；非索引色模式 `color_depth ≥1`、`alpha_depth ≤16` | 致 | 4.2/5.4 |
| 7 | 调色盘项数由块长推导且 `1 ≤ N ≤ 2^位深`、`d(N) == 位深`（见 5.0）；旧头两个 count 忽略 | 致 | 5.0/5.4 |
| 8 | `interlace_method == 0`；各层 `filter_method ≤ 4` | 致 | 3.2/3.3/7.1.4 |
| 9 | `flags.bit3 == 0`、`bit6..15 == 0`；`bit0 ∈ {0,1}`；非索引色模式 `bit2=0`、`bit4=0`、`bit5=0` | 致 | 4.3/5.4 |
| 10 | 首个关键块与关键块集合/顺序符合 `color_model`、`alpha_depth` 与 `bit0` 推导的预期，`IEND` 末尾 | 致 | 6.3/8.1.1 |
| 11 | 所有关键块与头部 CRC 正确 | 致 | 6.6 |
| 12 | 分段块连续、同类型 | 致 | 6.5 |
| 13 | INDEXED：`RGB_PLT` 及存在时 `ALF_PLT` 长度 `== N×B` 且能被 B 整除；NON_INDEXED：两者必须均缺席；`alpha_depth=0` 时 alpha 组均缺席；INDEXED 且 `color_depth=0` 时 `RGB_LYR` 必须缺席 | 致 | 5.0/5.3/5.4 |
| 14 | `raw_size` 与模型公式一致：INDEXED `H×ceil(W×d/8)`；NON_INDEXED 颜色 `H×ceil(W×3×color_depth/8)`、alpha `H×ceil(W×alpha_depth/8)` | 致 | 3.3/3.4 |
| 15 | `final_blob` 与各 `compressed_size`、`raw_size` 长度自洽 | 致 | 7.2 |
| 16 | INDEXED 索引 `c < N_color`、`a < N_alpha`（实际项数，非 `2^位深`）；NON_INDEXED 解包样本位宽与头字段一致 | 致 | 2.3/3.4/5.0 |
| 17 | `algorithm_id` 已注册或双方约定 | 致（必需层） | 8.8 |
| 18 | 若存在 `comp` 块，需出现在引用它的层之前（v1.0 不触发） | 致 | 6.3/9.2 |
| 19 | 辅助块 CRC、未知辅助块 | 警 | 6.4/6.6 |
| 20 | `ALF_LYR` 损坏（颜色层完好） | 恢 | 12 |
| 22 | v1.0 的 `compression_ratio` 与 `raw_size`/`final_size` 大致相符（v1.1 无该字段） | 警 | 7.1.2 |
| 24 | 两方案字段各自受支持（`0x00`/`0x08` 或 `0xFF`；`0x04`/`0x05` 永久退役，其他官方编号报错） | 致 | 4.2/8.1 |
| 25 | 官方方案所在层的 Stage 序列与方案定义一致（`filter_method` 独立；S8 强制 0） | 警 | 8.1/8.2–8.5 |
| 26 | 方案适用性：S8 仅用于 INDEXED 两层（alpha、独立 RGB 颜色层或联合盘颜色层）；INDEXED `color_depth=0` 时对应方案必须为 S0；S8 的 `filter_method == 0` | 致 | 8.1.1/8.3 |
| 27 | 模型绑定：S8 不得用于 NON_INDEXED；非索引色模式 `color_format=alpha_format=0`、`bit2=0`、不得出现调色盘块 | 致 | 5.4/8.1.1 |
| 29 | 头部推导的预期关键块集合与实际出现的关键块集合完全一致 | 致 | 8.1.1/6.3 |
| 30 | `bit5=1` 时：INDEXED、`alpha_depth=0`、`alpha_scheme_id=0`、`color_format ∈ {1,3,7}`、`bit1=1`；`bit5=0` 时无联合盘约束 | 致 | 4.3/5.1/11 |

> **编号说明**：校验项 #21、#23、#28 已随对应字段/方案废止；为保持正文交叉引用有效，编号保留但不再复用。

---

## 14. 解码器一致性等级

为便于实现者声明能力，定义三级，并同时按表示模型细分：

| 等级 | 必须支持的方案 | 必须支持的能力 |
| --- | --- | --- |
| **L1 基础** | 两方案字段均为 `S0`（`0x00`）的文件（两模型均可） | 签名与头（含 CRC）、`color_model` 判定、关键块（含分段）、滤波 0、INDEXED 双调色盘与非索引色模式无调色盘布局、关键/辅助块规则、致命错误处理 |
| **L2 标准** | `S0`、`S8` | L1 + 算法 `ALPHA_PLANE_CTX` + 常用辅助块（`cspc`/`gama`/`phys`/`bkgd`/`ornt`/`time`/`meta`） |
| **L3 完整** | `S0`/`S8`/`CUSTOM` | L2 + `CUSTOM` 自描述 Stage + `iccp`/`comp`/`extd` + 超大图层分段处理 |

解码器不得（MUST NOT）声明超出实际支持范围的等级。两个方案字段各自独立：例如 L2 解码器可处理「INDEXED 颜色 S8 + alpha S8」，但遇任一层为 CUSTOM 须按不支持处理。编码端应选择目标受众支持的方案；面向 L2 受众时两层仅可用 S0/S8。

---

## 15. 一致性与合规声明

符合本规格的 VADG v1.0/v1.1 文件必须（MUST）满足（差异项按版本标注）：

- 签名 9 字节完全匹配 `A5 56 41 44 47 0D 0A 1A 0A`，首字节为非 ASCII 的 `0xA5`；
- `version_major=1`、`version_minor=0`（v1.0）或 `1`（v1.1，编码端默认）；`header_size=36`（编码端只写新头；解码端兼容读取 ≥52 旧头）；`header_crc32` 正确；`reserved`(1B)@31=0；`flags.bit0 ∈ {0,1}`、`bit3=0`、`bit6..15=0`；`bit5=1` 时满足 4.3/5.1/13 的联合盘约束；
- `color_model ∈ {0,1}`，头字段完整满足该模型约束（5.3/5.4）：非索引色模式两 format 全 0、`color_depth ≥1`、`flags.bit2=0`；调色盘项数不入头，由块长推导并满足 5.0 关系；
- 两个 `*_scheme_id` 各为已注册值（`0x00`/`0x08` 或 `0xFF`），Stage 序列与 8.1/8.2–8.5 一致，且满足 8.1.1 的模型绑定、适用层、0bit 与滤波约束；
- 所有多字节字段按大端序；
- 关键块集合与顺序与头字段推导的预期一致、与 `flags.bit0` 一致、CRC 正确；`chunk_id` 合法（关键 ≤0x7F、辅助 ≥0x80）；非索引色模式下无调色盘块；
- INDEXED 下两 depth ≤16，调色盘长度严格等于 `N × B`（单块，N 为实际项数，允许非 2 的幂）；`alpha_depth=0` 时 alpha 组均省略；`color_depth=0` 时省略 `RGB_LYR`、颜色方案 S0、索引隐式取 0；联合盘（`bit5=1`）下仅一个带 A 的 `RGB_PLT`、无 alpha 组、最终 alpha 取表项 A；非索引色模式下颜色层按 3.4、alpha 层按 3.1 打包；
- LayerData 中 `raw_size`（按 3.3）、各 `compressed_size`、`final_blob` 长度自洽；每层 `filter_method ≤4`；
- v1.0 的 `compression_ratio` 按 7.1.2 计算，v1.1 不写；有损性按 7.1.3 由 `flags.bit4` 判定；
- 分段块仅用于图层、连续同类型；`comp` 先于引用它的层；使用已注册算法编号（或明确标注私有编号）。

---

## 16. 安全性与实现限制

- **内存与尺寸**：检查 `width × height`、调色盘项数、`raw_size` 是否超实现阈值，防止内存过度分配。INDEXED 调色盘恒 ≤512 KiB；非索引色颜色层 `raw_size = H×ceil(W×3×color_depth/8)` 可在读块前由头估算。建议默认上限：`raw_size ≤ 1 GiB`、`width×height ≤ 2^30`；超出可拒绝（致命错误）。
- **整数溢出**：所有 `2^d`、`N×B`、`H×row_bytes`、`W×3×color_depth` 计算用 ≥64 位整数。非法位深直接拒绝（见 #6）。
- **解压炸弹**：限制 `compressed_size` 与 `raw_size` 的膨胀比（如 ≤1000:1）及流水线阶段总输出。
- **分段总数**：限制单个逻辑体的分段数（如 ≤65535），防恶意构造大量小块。
- **私有算法/私有格式**：仅接受可信来源，避免执行不可信参数。

---

## 17. 媒体类型与文件扩展名

- 文件扩展名：`.vadg`
- 建议 MIME 类型：`image/vnd.vadg`（首选），兼容环境可用 `image/x-vadg`
- 文件魔数：`A5 56 41 44 47 0D 0A 1A 0A`

---

## 附录 A：字段速查表

| 结构 | 字段 | 大小 | 取值/约束 |
| --- | --- | --- | --- |
| 签名 | `signature` | 9B | `A5 56 41 44 47 0D 0A 1A 0A`（首字节 `0xA5` 非 ASCII） |
| 头 | `version_major`/`version_minor` | 1B/1B | 1 / 0(v1.0) 或 1(v1.1 紧凑) |
| 头 | `header_size` | 2B | 36（大端；≥52 为旧头兼容读取） |
| 头 | `color_depth` | 1B | INDEXED 索引位深 0–16（实际项数 ≤2^d，可非 2 的幂）；NON_INDEXED 每通道位深 1–16（附录 G） |
| 头 | `alpha_depth` | 1B | 两模型：0=无 alpha；>0 为索引位深(INDEXED)/样本位深(NON_INDEXED)，上限 16 |
| 头 | `color_format` | 1B | INDEXED 枚举见 5.1；NON_INDEXED 必须为 0 |
| 头 | `alpha_format` | 1B | INDEXED 枚举见 5.2；NON_INDEXED 必须为 0 |
| 头 | `interlace_method` | 1B | 0 |
| 头 | `flags` | 2B | bit0=层顺序(默认0)，bit1=HAS_ALPHA(联合盘恒1)，bit2=预乘提示(仅 INDEXED)，bit3=0，bit4=COLOR_QUANTIZED，bit5=JOINT_PALETTE，bit6–15=0 |
| 头 | `width`/`height` | 4B/4B | ≥1 |
| 头 | `color_scheme_id` | 1B | @28：0x00=S0、0x08=S8（仅 INDEXED）、0xFF=CUSTOM；0x04=S4 已退役 |
| 头 | `alpha_scheme_id` | 1B | @29：同一张表；模型绑定见 8.1.1；0bit 时必须 0x00 |
| 头 | `color_model` | 1B | @30：0=INDEXED(默认)，1=非索引色模式；其他非法 |
| 头 | `reserved` | 1B | @31，0 |
| 头 | `header_crc32` | 4B | @32，CRC32(偏移 0..31) |
| 块 | `chunk_length` | 4B | ≤0x7FFFFFFF；INDEXED 调色盘 = N×B（N 实际项数，≤2^位深，可非 2 的幂，≤512 KiB，单块）；联合盘仅 RGB_PLT 且每项带 A；NON_INDEXED 无调色盘块；图层可分段 |
| 块 | `chunk_id` | 1B | 0x00–0x04 已定义关键；0x80–0x89 已定义辅助；≤0x7F 关键、≥0x80 辅助 |
| 块 | `crc` | 4B | CRC32(chunk_id+data) |
| LayerData | `raw_size` | 4B(v1.1)/8B(v1.0) | INDEXED `H×ceil(W×d/8)`；NON_INDEXED 颜色 `H×ceil(W×3×color_depth/8)`、alpha `H×ceil(W×alpha_depth/8)`；v1.1 上限 1 GiB |
| LayerData | 有损性 | — | 不设独立字段；由 `flags.bit4` 判定（7.1.3） |
| LayerData | `compression_ratio` | 2B（仅 v1.0） | Q8.8 `raw_size/final_size`（7.1.2）；v1.1 不写 |
| LayerData | `filter_method` | 1B | 0–4（每层独立；S8 强制 0） |
| LayerData | `stage_count` | 1B（v1.0 或 v1.1 CUSTOM） | 官方方案 v1.1 不写；CUSTOM 为 0–255 |
| Stage | `algorithm_id`/`params_len`/`compressed_size` | 1B/2B/4B(v1.1)/8B(v1.0) | 构建块仅 0x08（8.8；0x05 已退役）；v1.1 官方方案省略整个 Stage |
| 辅助块 | `cspc`/`iccp`/`gama`/`phys`/`bkgd`/`ornt`/`time`/`meta`/`comp`/`extd` | — | 见第 9 章 |

---

## 附录 B：字节级示例

### B.1 INDEXED 示例（双调色盘）

**图像**：2×2，`color_model=0`，`color_depth=2`（4 色盘），`alpha_depth=1`（2 个 alpha 值），`color_format=RGB8`，`alpha_format=U16`，两层 `filter_method=0`、S0 不压缩。

- 签名：`A5 56 41 44 47 0D 0A 1A 0A`。
- 头：`header_size=36`（`00 24`）、`version_minor=1`、`width=2`、`height=2`、`flags=0x0002`（bit1=有 alpha）、两个 `*_scheme_id=0x00`、`color_model=0x00`、`reserved=00`，`header_crc32` 覆盖 `0..31`。无项数字段：颜色盘项数 `12/3=4`、alpha 盘 `4/2=2`，均由块长推导。
- `RGB_PLT`（`0x00`）：`[红 FF0000, 绿 00FF00, 蓝 0000FF, 白 FFFFFF]`，`chunk_length=12`。
- `ALF_PLT`（`0x02`）：`[0x0000 透明, 0xFFFF 不透明]`，`chunk_length=4`。
- 颜色索引：行0 `[0,1]` → `0001` 补零 `0x01`；行1 `[2,3]` → `1011` 补零 `0xB0`。RGB_LYR 原始数据 `01 B0`。v1.1 LayerData = `raw_size=2`(4B) + `filter=00` + `final_blob=01 B0`，`chunk_length=7`。
- alpha 索引：行0 `[1,1]` → `0xC0`；行1 `[0,1]` → `0x40`。ALF_LYR 原始数据 `C0 40`，同样 `chunk_length=7`。
- 解码结果：左上红/不透明，右上绿/不透明，左下蓝/透明，右下白/不透明。

> 此例展示 `bit0=0` 布局、`N × B` 调色盘字节数（此处 N 恰为满项数）、两层均 S0 的用法；CRC 从略。

### B.1b 非 2 的幂调色盘示例

**图像**：1×5，`color_model=0`，`color_depth=3`（可寻址 8 项），只用到 **5 种颜色**，`color_format=RGB8`（B=3）。

- `RGB_PLT`：`chunk_length = 5 × 3 = 15` 字节，`N = 15/3 = 5`。
- 校验：`d(5, false) = ceil(log2 5) = 3 == color_depth` → 合规；写 `color_depth=2` 则 `2^2=4 < 5` 不合规，写 `4` 则 `d(5)≠4` 亦不合规。
- 像素索引范围 `0..4`，解出 `5/6/7` 即越界致命错误。
- 相比补齐到 8 项（24 B）省 9 B，位深仍为 3bit/像素。

### B.1c 联合 RGBA 调色盘示例（bit5=1）

**图像**：2×2，出现 3 种 `(RGB, α)` 组合：不透明红 `(255,0,0,255)`、半透明红 `(255,0,0,128)`、透明蓝 `(0,0,255,0)`。

- 头：`flags=0x0022`（bit1+bit5）、`color_format=1`(RGBA8)、`alpha_depth=0`、`color_scheme_id=0x08`(S8)、`alpha_scheme_id=0x00`；`color_depth = ceil(log2 3) = 2`。
- `RGB_PLT` 写 3 项共 12 B：`FF 00 00 FF | FF 00 00 80 | 00 00 FF 00`；`d(3,false)=2 == color_depth` → 合规。
- 每像素 2bit 联合索引；双层独立盘表达同图需「2 色 + 3 级 alpha」，合计 4bit/像素并多出两个 alpha 组块。联合盘用 2bit/像素且无 alpha 层。
- 解码时 RGBA 直接取对应表项；`bit2=0` 无需反预乘。

### B.2 非索引色模式示例（无调色盘，S0）

**图像**：2×1，`color_model=1`，`color_depth=8`（每通道 8bit），`alpha_depth=0`，两 format=0，`flags=0x0000`，两 `*_scheme_id=0x00`。

- 头部判定：非索引色模式 → 无 `RGB_PLT`/`ALF_PLT`；`alpha_depth=0` → 无 `ALF_LYR`；仅期待 `RGB_LYR`；S0 → 无 Stage。
- 像素 `(255,0,0)`、`(0,128,255)` 按 3.4 打包 → `FF 00 00 00 80 FF`（`raw_size = 1×ceil(2×3×8/8) = 6`）。
- RGB_LYR 的 v1.1 LayerData = `raw_size=6`(4B) + `filter=00` + `final_blob=FF 00 00 00 80 FF`，`chunk_length=11`。
- 关键块仅 `RGB_LYR` 与 `IEND`，**无调色盘块**。UI 素材通常色数很少，INDEXED 仍更省字节。

---

## 附录 C：CRC32 参考实现（伪代码）

```text
crc = 0xFFFFFFFF
for byte in data:
    crc ^= byte
    for 8 times:
        if crc & 1: crc = (crc >> 1) ^ 0xEDB88320
        else:       crc >>= 1
crc = crc ^ 0xFFFFFFFF
```

`data` 对块为 `chunk_id`（1 字节）与 `chunk_data` 的拼接；对头部为文件偏移 `0..31` 的 32 字节（旧版 52 字节头为 `0..47`）。

---

## 附录 D：版本演进规则

1. **次版本（minor）递增**：新增辅助块、算法编号、枚举值或 flags 位等向后兼容扩展。旧解码端按 6.4 跳过未知辅助块。
2. **主版本（major）递增**：改变签名、字节序、头字段结构、块通用结构、关键块语义等不兼容变更。
3. 任何扩展不得改变已有字段的含义与长度。
4. **兼容性时间线**（规格尚未正式发布，仅说明技术上的兼容关系）：
   - **Rev.15**：`color_model` 启用原保留字节（原要求为 0），`0x00` 定义为 INDEXED，故此前合规文件可被新解码器正确识别（向后兼容）；旧解码器遇 `color_model=1` 会因保留位非 0 拒绝（**单向不兼容：旧读新**）。
   - **Rev.23**：头由 52 缩为 36 字节，删除两个 u64 项数字段，项数改由块长推导并允许非 2 的幂。编码端只写 36 字节头；解码端按 `header_size` 兼容读取（**单向兼容**）。
   - **Rev.25（v1.1）**：`version_minor` 由 0 增至 1；LayerData 的 `raw_size`/`compressed_size` 由 u64 收窄为 u32、删除 `compression_ratio`，官方方案 Stage 由头部推导不再写入；全零 `cspc` 省略。v1.1 解码端同时支持两布局（**单向兼容**）。
   - **Rev.27**：删除 S4/CTX_ARITH，`0x04`/`0x05` 退役。当前方案仅 S0/S8/CUSTOM，算法构建块仅 `ALPHA_PLANE_CTX`。

---

## 附录 E：文件头与整体设计依据（对照 PNG / GIF）

| 设计项 | VADG 做法 | 参考的成熟做法 | 收益 |
| --- | --- | --- | --- |
| 签名首字节 | `0xA5`（非 ASCII，独立选取，避开 PNG 的 `0x89`） | PNG `0x89`、JPEG `0xFF` | 与文本区分，形成独有标识 |
| 签名标识串 | ASCII `"VADG"` | PNG `"PNG"`、GIF `"GIF87a"` | 便于工具识别 |
| 尾检测序列 | `0D 0A 1A 0A` | PNG 同款功能性检测序列 | 检测文本转换与截断 |
| 字节序 | 大端序 | PNG/JPEG/TIFF | 跨平台一致 |
| 头 CRC | `header_crc32` | PNG IHDR CRC | 关键参数损坏可检测 |
| 块结构 | 长度(u32)+类型+数据+CRC32 | PNG 四段式 | 流式解析、逐块校验 |
| 分段拼接 | 连续同类型图层块拼接 | PNG 多 `IDAT` | 解除 u32 长度对超大图层数据的限制 |
| 块类型标识 | u8 编号（值域分区） | PNG `char[4]` + 首字母大小写 | 每块省 3B；最高位即可判断未知块能否跳过 |
| 表示模型 | `color_model` 显式指明是否为索引色模式 | PNG color type 0/2/3/4/6、GIF 全局色表 | 同一格式支持索引色与非索引色，按内容选择 |
| 分层压缩 | `S8` = 索引位平面 + 邻域上下文区间编码 | PNG IDAT 用 DEFLATE、WebP 用 VP8L | 针对 UI 少色索引矩阵与近二元 alpha 建模 |
| 滤波 | 5 种（含 Paeth） | PNG 行滤波 | 提升压缩率 |
| 颜色管理 | `cspc`/`iccp`/`gama`/`bkgd` | PNG `sRGB`/`iCCP`/`gAMA`/`bKGD` | 跨设备颜色一致 |
| 物理尺寸/方向/时间 | `phys`/`ornt`/`time` | PNG `pHYs`、EXIF、PNG `tIME` | 正确显示尺寸与朝向 |
| CRC 算法 | CRC-32 / IEEE 802.3 | PNG 同款 | 生态可复用 |
| 结束标记 | `IEND` 空块 | PNG `IEND` | 明确边界，检测截断 |

> VADG 借鉴成熟**思路**而非具体取值：首字节独立选 `0xA5`，与 PNG 明确区分；保留可变位深、双层独立压缩、层顺序可配置等原创特性。

---

## 附录 F：编码/解码流程示意（伪代码）

```text
# ===== 编码 =====
model = INDEXED if not specified else given_model
color_scheme = S0 if not specified else given_color_scheme
alpha_scheme = S0 if not specified else given_alpha_scheme
color_cfg = EXPAND_SCHEME(color_scheme)      # 查表得 stages（filter_method 独立）
alpha_cfg = EXPAND_SCHEME(alpha_scheme)
assert(SCHEME_MODEL_OK(color_scheme, model, 'color', color_depth))   # 8.1.1/#26/#27
assert(SCHEME_MODEL_OK(alpha_scheme, model, 'alpha', alpha_depth))
assert(color_scheme != S8 or color_cfg.filter_method == 0)
assert(alpha_scheme != S8 or alpha_cfg.filter_method == 0)

if model == NON_INDEXED:
    assert(color_depth >= 1 and color_format == 0 and alpha_format == 0 and flags.bit2 == 0)
    assert(not flags.bit5)                   # 联合盘仅 INDEXED 合法

# Rev.24 可选：同一次量化派生联合盘候选，与双盘按字节数择小
def make_joint(color_idx, alpha_idx, color_pal, alpha_pal):
    pairs = distinct((color_idx[i], alpha_idx[i]) for i in pixels)   # 稀疏组合，非笛卡尔积
    pairs = sort_by_rgb_locality_then_alpha(pairs)
    pal   = [(color_pal[c].rgb, alpha_pal[a]) for (c, a) in pairs]   # 每项 4B RGBA8
    index = {pair: i for i, pair in enumerate(pairs)}
    idx   = [index[(color_idx[i], alpha_idx[i])] for i in pixels]
    return pal, idx, ceil_log2(len(pal)), S8                          # 单项时 d=0/S0

if flags.bit5 and alpha_depth > 0 and model == INDEXED and eligible:
    joint_file = assemble(make_joint(...))
    if len(joint_file) < len(dual_file): output = joint_file
# 项数不入头；N 由块长推导，允许非 2 的幂（5.0）

header = signature + fields(model, version_minor=1,
                            color_scheme_id, alpha_scheme_id, bit0, ...) + crc32(...)
write(header)                                # 36B，CRC 覆盖前 32B
write_color_chunks(gama, bkgd, ...)          # cspc 仅非默认时写

ID_RGB_PLT, ID_RGB_LYR, ID_ALF_PLT, ID_ALF_LYR, ID_IEND = 0x00, 0x01, 0x02, 0x03, 0x04

def build_layer(raw, cfg):                   # cfg = {filter_method, stages, scheme_id}
    filtered = apply_filter(raw, cfg.filter_method)     # 参考编码器恒为 0
    final = apply_pipeline(filtered, cfg.stages)        # 按方案压缩（S8）
    out = pack_u32(len(filtered)) + pack_u8(cfg.filter_method)   # v1.1 紧凑
    if cfg.scheme_id == 0xFF:                # 仅 CUSTOM 写 Stage
        out += pack_u8(len(cfg.stages)) + serialize(cfg.stages, compressed_size_width=4)
    return out + final

def write_chunk(cid, data):                  # 块头 = 长度(u32)+chunk_id(u8)+CRC(u32)
    write(pack_u32(len(data)) + pack_u8(cid) + data + pack_u32(crc32(pack_u8(cid) + data)))

def write_color_group():
    if model == INDEXED:
        write_chunk(ID_RGB_PLT, serialize_palette(...))            # 含 color_depth=0 的 1 项
        if color_depth > 0: write_chunk(ID_RGB_LYR, build_layer(color_raw, color_cfg))
    else:                                                          # 无调色盘，图层恒存在
        color_raw = pack_rgb_samples(pixels, color_depth)           # 3.4
        write_chunk(ID_RGB_LYR, build_layer(color_raw, color_cfg))

alpha_raw = pack_indices_or_samples(alpha_values, alpha_depth)     # 3.1
if bit0 == 0:
    write_color_group()
    if alpha_depth > 0: write_group(ID_ALF_PLT, ID_ALF_LYR, alpha_raw, alpha_cfg)
else:
    if alpha_depth > 0: write_group(ID_ALF_PLT, ID_ALF_LYR, alpha_raw, alpha_cfg)
    write_color_group()
write_optional(chunks...)
write_chunk(ID_IEND, "")

# ===== 解码 =====
assert(read(9) == SIGNATURE)
hs = peek_u16_at(11)                             # header_size
if hs == 36:  fields = read(27); assert(check_header_crc(first32))
              # version_minor=0 → 传统 LayerData；=1 → 紧凑 LayerData
elif hs >= 52: fields = read(43); assert(check_header_crc(first48))  # 旧头 count 忽略
else: raise Fatal("unsupported header_size")
ctx = parse_fields(fields)                       # 含 color_model / bit5 / 两 scheme_id
if ctx.joint:                                    # #30 联合盘头部约束
    assert(ctx.model == INDEXED and ctx.alpha_depth == 0 and ctx.alpha_scheme == 0)
    assert(ctx.color_format in (1, 3, 7) and ctx.flags.bit1)
# 读调色盘时：N = chunk_length/B，校验 1<=N<=2^depth 且 ceil(log2(N))==depth（5.0）

# 头部自描述：读块前推导应出现的关键块集合（8.1.1/#29）
expected = []
if ctx.model == INDEXED: expected.append(ID_RGB_PLT)
if ctx.model == NON_INDEXED or ctx.color_depth > 0: expected.append(ID_RGB_LYR)
if ctx.alpha_depth > 0 and not ctx.joint:
    if ctx.model == INDEXED: expected.append(ID_ALF_PLT)
    expected.append(ID_ALF_LYR)

def get_cfg(sid, model, layer, depth, joint=False):
    if sid in SCHEME_TABLE:                      # 0x00/0x08：查表得 stages（8.1）
        assert(SCHEME_MODEL_OK(sid, model, layer, depth, joint))
        cfg = EXPAND_SCHEME(sid)
        if sid == S8: assert(cfg.filter_method == 0)
        return cfg
    if sid == 0xFF: return None                  # CUSTOM：按文件内 stages 解码
    raise Fatal("unsupported layer scheme id")   # 官方保留区不支持

color_cfg = get_cfg(ctx.color_scheme_id, ctx.model, 'color', ctx.color_depth, ctx.joint)
alpha_cfg = get_cfg(ctx.alpha_scheme_id, ctx.model, 'alpha', ctx.alpha_depth) if ctx.alpha_depth > 0 else None

def read_chunk():                                # 返回 (chunk_id, chunk_data)，已校验 CRC
    n = unpack_u32(read(4)); cid = unpack_u8(read(1))
    data = read(n); assert(crc32(pack_u8(cid) + data) == unpack_u32(read(4)))
    return cid, data

groups = {}
while True:                                      # 按 chunk_id 分组，同 id 分段拼接
    cid, data = read_chunk()
    if cid == ID_IEND: break
    groups[cid] = groups.get(cid, b"") + data
assert(set(k for k in groups if k in KEY_IDS) == set(expected))   # #29：集合必须完全一致

if ctx.model == NON_INDEXED:
    color_samples = decode_layer(groups[ID_RGB_LYR], color_cfg)   # 逆滤波 + 逆解压
    color = unpack_rgb_samples(color_samples, ctx.color_depth)    # 3.4
    pal_color = None
else:
    idx_color = decode_layer(groups[ID_RGB_LYR], color_cfg) if ctx.color_depth > 0 else 0
    pal_color = groups[ID_RGB_PLT]
alpha = 0
if ctx.joint:                                    # 联合盘：alpha 直接来自 RGBA 表项
    image = [(pal_color[idx].rgb, pal_color[idx].a) for idx in idx_color]
elif ctx.alpha_depth > 0:
    a = decode_layer(groups[ID_ALF_LYR], alpha_cfg)
    pal_alpha = groups[ID_ALF_PLT] if ctx.model == INDEXED else None
    image = reconstruct(ctx.model, pal_color, color, pal_alpha, a)
else:
    image = reconstruct(ctx.model, pal_color, color, None, None)
```

---

## 附录 G：调色盘位深上限的设计论证（为何从 32bit 收紧到 16bit）

本附录记录 Rev.4 将 `color_depth` 上限由 32bit 收紧为 **16bit** 的决策依据。核心结论：**32bit 索引位深（2^32 项）没有任何现实场景能用满，却带来体积、内存与实现复杂度的显著代价。**

首先要澄清：`color_depth` 是**索引位深**（决定调色盘里能有多少个颜色项），不是每通道精度（后者由 `color_format` 决定）。32bit 索引意味着需预先构造 43 亿个颜色项供像素引用。主流索引色格式（GIF、PNG-8、索引 BMP、Photoshop 索引模式）均封顶在 8bit/256 色，这是产业界三十年实践的甜点值。

四个维度一致指向 16bit：

| 维度 | 现实上限 | 对 32bit 索引的含义 |
| --- | --- | --- |
| 图像像素数 | 8K ≈ 3,300 万像素（<2^25） | 颜色种类不可能超过像素数，2^32 项中 >99.9% 永不引用 |
| 人眼分辨力 | 约 1,000 万种可区分颜色 | 超过约 2^24 的差异人眼无法分辨 |
| 显示硬件 | 消费级 8bit/通道，HDR10 10bit，专业母版 12bit | 端到端最多约 12bit/通道，32bit 远超呈现能力 |
| 内存与体积 | 调色盘 = `2^d × B` | 32bit + RGB8 = 12 GiB；32bit + RGBA16 = 32 GiB，脱离"图像"范畴 |

高要求场景核查：医学 DICOM / 卫星多光谱的高精度体现在**每通道位深**（12–16bit）与波段数，而非索引项数；专业调色 / 电影母版用 12bit/通道，是通道精度需求；科学伪彩 LUT 典型 256–65,536 项，16bit 完全覆盖；游戏调色板纹理均为 256 色级别。均不构成保留 32bit 的理由。

**收益**：①消除体积炸弹（调色盘最大从 32 GiB 降至 512 KiB）；②调色盘恒为单块，移除分段路径；③`color_depth > 16` 可直接判致命，避免诱导性溢出；④与 `alpha_depth` 对称，规则一致；⑤保留可变位深（0–16bit 逐位可选）这一核心创新。

> 结论：16bit 是在不牺牲任何现实用例的前提下，换取更简单、更安全、更高效的规格。若未来出现确凿需求，可通过主版本升级重新评估。

---

## 修订记录

> 以下保留历史修订记录（含当时的术语 DIRECT /「直接色」；现行术语为「索引色模式 / 非索引色模式」，`color_model = 1` 仅表示不使用调色盘索引）。规格尚未正式发布，历次不兼容变更均无需迁移路径。

| 版本 | 日期 | 说明 |
| --- | --- | --- |
| 1.0 | 2026-11-20 | 首次发布：可变 alpha 位深（0–16bit）、可变调色盘位深（0–32bit）、双层独立压缩、分级流水线与可扩展算法注册表。 |
| Rev.1–2 | 2026-11-20 | 头对齐主流惯例（非 ASCII 首字节 + 标识 + 检测序列，大端序，u32 块长）；签名首字节独立化为 `0xA5`；补充调色盘存储公式与字节布局示例。 |
| Rev.3 | 2026-11-20 | 查漏补缺（对照 PNG/GIF/WebP）：引入分段块拼接；新增头 CRC、颜色空间/ICC/Gamma/物理尺寸/背景/方向/时间等辅助块；区分关键/辅助块；补充像素重构、校验清单、错误级别、一致性等级、MIME 与规范性引用。 |
| Rev.4 | 2026-11-20 | 调色盘位深上限由 32bit 收紧为 16bit（论证见附录 G）；调色盘恒单块，移除其分段路径。 |
| Rev.5 | 2026-11-20 | 移除渐进式；`flags.bit0` 改为 `LAYER_ORDER`；`algorithm_id` 由 u32 缩为 u8。 |
| Rev.6–7 | 2026-11-20 | 增加实用压缩方案、有损声明与 `compression_ratio`；分层针对性压缩；`filter_method` 下沉到每层 LayerData；头缩为 52 字节。 |
| Rev.8–10 | 2026-11-20/23 | 改为方案级直接调用；按场景增加 S4/S6 等方案并澄清位深关系；明确无 alpha 通道语义（`alpha_depth=0` 时两 alpha 块同时省略）；块类型助记名重命名并由 4B ASCII 改为 1B 编号，每块省 3B。 |
| Rev.11–13 | 2026-11-23 | 按场景重构方案（新增 S4/S6）；明确位深与方案关系；澄清 S4 不保证通用更优。 |
| Rev.14–16 | 2026-11-23 | 架构重构：头 `scheme_id` 拆为两个分层方案字段；算法注册表大幅瘦身；新增非索引色模式与头部自描述；移除冗余的 `layer_flags` 有损位，改由 `flags.bit4` 声明。 |
| Rev.17–20 | 2026-11-24 | 澄清滤波邻居取值（编码端取原始字节、解码端取已重建字节）；基于全场景基准（432 场景 3000+ 次编码）逐步淘汰 S2/S7、S6/S9、S3 等被支配方案，相应编号永久退役。 |
| Rev.21–22 | 2026-12-01 | 文档精简：正文方案收敛为 S0/S4/S8/CUSTOM、2 种算法构建块，修订记录移至文末；术语更正为「索引色模式 / 非索引色模式」。仅文档调整。 |
| Rev.23 | 2026-12-01 | 头由 52 缩为 36 字节；调色盘项数改由块长推导并允许非 2 的幂；编码端量化只输出真实聚类中心。代码先行落地。 |
| Rev.24 | 2026-12-01 | 新增联合 RGBA 调色盘（`bit5`）：单张带 A 的 `RGB_PLT`、无 alpha 组，S8 扩展至联合盘颜色层；自动编码器在内存中比较双盘与联合盘按字节择小；新增校验项 #30。 |
| Rev.25 | 2026-12-04 | 紧凑层布局（编码端默认写 v1.1）：`version_minor=1`、u64 收窄为 u32、删除 `compression_ratio`、官方方案 Stage 由头部推导、全零 `cspc` 省略；实现侧移除 S1/RLE/Huffman，滤波 0 走 memcpy，可选特性改为编译开关。 |
| Rev.26 | 2026-12-04 | S8 扩展到 INDEXED 独立 RGB 索引颜色层（`bit5=0`），`filter_method` 仍强制 0。 |
| Rev.27 | 2026-12-04 | 彻底删除 S4/CTX_ARITH：实测 `ALPHA_PLANE_CTX` 在结构化索引矩阵上普遍更优（棋盘 −93.8%、梯度 −58.5%、圆形 −33%），仅近随机/高位深平滑梯度上落后 0.1–3.35%。方案收敛为 S0/S8/CUSTOM，算法构建块仅 `ALPHA_PLANE_CTX`；L2=S0/S8、L3=S0/S8/CUSTOM；两编号永久退役。 |
