# VADG JavaScript 编解码库（codec-lib）

纯 JavaScript 的 VADG **解码器 + 编码器**，可在浏览器和 Node.js 中运行，不需要编译步骤。

本目录只存放**供其他代码引用的库文件**（ESM 入口、源码、单文件压缩版及其依赖）。Node 工程的构建脚本、测试和可直接运行的查看 / 转码页面位于 `../usage-demo/`。

## 文件一览

| 文件 | 用途 |
| --- | --- |
| `vadg-decode.min.js` | 解码单文件，IIFE，暴露全局 `VADG`（约 19 KB，零依赖），供 `<script>` 直接引用 |
| `vadg-encode.min.js` | 编码单文件，IIFE，暴露全局 `VADGEncoder`（约 22 KB，零依赖），供 `<script>` 直接引用 |
| `vadg-all.min.js` | 编解码合一单文件，IIFE，同时暴露 `VADG` 与 `VADGEncoder`（约 39 KB） |
| `index.js` | 解码 ESM 入口 |
| `encode.js` | 编码 ESM 入口 |
| `all.js` | 编解码合一 ESM 入口，构建 `vadg-all.min.js` 使用 |
| `src/` | 解码、编码与字节 / 算法实现 |

构建这两个单文件、运行测试、使用查看 / 转码页面，见 `../usage-demo/README.md`。

## 支持范围

| 方案 | 说明 | 解码 | 编码 |
| --- | --- | --- | --- |
| S0 / NONE | 无压缩 | 是 | 是 |
| S8 / ALPHA_PLANE_CTX | 位平面上下文（索引矩阵） | 是 | 是（INDEXED alpha / 独立 RGB 颜色 / 联合盘颜色层） |
| CUSTOM / 0xFF | 按文件 stage 描述符解码 | 是 | — |

同时支持索引色模式 / 非索引色模式、1–16 bit 位深、alpha-first 层顺序、多种调色盘与 alpha 格式。非索引色模式表示无调色盘，样本按位深打包后编码，并非直接存放 RGBA。方案仅 S0 / S8 / CUSTOM；`S4`/`CTX_ARITH`（0x04/0x05）已永久退役，其他官方编号未定义，解码器一律拒绝。

## 快速开始

### 浏览器：显示一个 .vadg

```html
<canvas id="view"></canvas>
<script src="./vadg-decode.min.js"></script>
<script>VADG.render('#view', './image.vadg');</script>
```

`render(canvas, url, options?)` 一次完成请求、解码和绘制，返回 `Promise<VadgImage>`。也可声明式批量加载：

```html
<canvas data-vadg-src="./icon.vadg"></canvas>
<script>VADG.renderAll();</script>
```

### 浏览器：把图片转成 .vadg

```html
<input id="file" type="file" accept="image/*">
<script src="./vadg-encode.min.js"></script>
<script>
  document.getElementById('file').addEventListener('change', async (event) => {
    const bytes = await VADGEncoder.imageToVadg(event.target.files[0]);
    VADGEncoder.downloadVadg(bytes, 'image.vadg');
  });
</script>
```

`imageToVadg(source, options?)` 接受图片 `File`/`Blob`、URL、`<img>`、`<canvas>` 或 `ImageData`，返回 `Uint8Array`。传 `{ returnImage: true }` 时返回 `{ bytes, image }`。`options.maxSize` 默认 2048，超大图会等比缩小。

### ES Module / Node.js

```html
<script type="module">
  import { render } from './index.js';
  await render('#view', './image.vadg');
</script>
```

```js
import { readFileSync } from 'node:fs';
import { decodeVadg } from './codec-lib/index.js';
import { encodeVadg } from './codec-lib/encode.js';

const image = decodeVadg(readFileSync('image.vadg'));
const file = encodeVadg({ width: image.width, height: image.height, rgba: image.rgba });
```

单文件是 IIFE 构建产物，不能用 `import` 取得具名导出；ESM 请使用 `index.js` / `encode.js`。

## 解码 API（`VADG`）

- `render(canvas, url, options?)`：请求 + 解码 + 绘制；canvas 支持元素或 CSS 选择器，url 支持 URL / `Blob` / 字节；`options` 可传 `{ fetch, fetchOptions }`。
- `renderAll(root?)`：渲染所有 `<canvas data-vadg-src="...">`。
- `decodeVadg(input)`：返回 `VadgImage`，字段见下表。
- `decodeVadgFile(file)`、`decodeVadgToImageData(input)`、`drawVadgToCanvas(input, canvas)`、`vadgToPngBlob(input)`。
- `VadgError`。

`VadgImage` 字段：`width`、`height`、`rgba`（`Uint8ClampedArray`，RGBA 顺序）、`'indexed'`/0（是，索引色模式）或 `'direct'`/1（否，非索引色模式；API 字面值保持兼容）、`colorDepth`、`alphaDepth`、`jointPalette`（bit5：是否为联合 RGBA 盘，此时 alpha 来自 `colorPalette` 表项 A）、`colorScheme`、`alphaScheme`、`colorLossy`、`warnings`，以及 INDEXED 文件的 `colorIndices` / `alphaIndices`（逐像素索引）和 `colorPalette` / `alphaPalette`（调色盘条目），便于重着色而不重新量化。

浏览器没有注册自定义图片格式的接口，`<img src="file.vadg">` 不会被原生识别；可用 `vadgToPngBlob()` 转 PNG，或用 Service Worker 拦截后转码。

## 编码 API（`VADGEncoder`）

- `PALETTE_METHODS`：`ADAPTIVE` / `SELECTIVE` / `PERCEPTUAL` / `DITHER`，与 C++ 查看器的调色盘选取方式一致。
- `extractColorPalette(rgba, width, height, depth, method?)`：返回 `1 << depth` 个 `0xRRGGBB` 颜色，可直接用于调色盘预览；颜色按 RGB 空间邻近顺序（Morton Z-order）排列，相邻索引对应相近颜色；`extractAlphaPalette(...)` 返回等长的 8 位灰度级。这是**预览用**接口（补齐到 `1 << depth`）；实际编码只写用到的项（可非 2 的幂），解码返回的调色盘长度即实际项数。
- `sortPaletteByLocality(keys)`：对显式调色盘做同样的空间邻近排序，可直接导出使用。
- `quantizeToPalette(...)` / `quantizeAlphaToPalette(...)`：把 RGBA 映射到显式调色盘，返回逐像素索引，便于在调色盘编辑前锁定索引。
- `encodeVadg` 支持 `colorPaletteMethod` / `alphaPaletteMethod` 选项（默认 ADAPTIVE），以及显式 `colorPalette` / `alphaPalette` 覆盖；传入 `preservePaletteOrder: true` 时保留显式 RGB 调色盘的原始顺序，否则仍按空间邻近排序。还可传 `colorIndices` / `alphaIndices` 直接使用给定索引打包（跳过重新量化），配合修改后的调色盘即可做到“只改某一格颜色，使用该格的像素同步变色”。Dither 会用 Floyd-Steinberg 扩散量化误差。
- `imageToVadg(source, options?)`：图片转 `.vadg` 字节（浏览器）。
- `imageFileToVadg(file, options?)`：同上，面向 `File`。
- `imageToRgba(source, options?)`：返回 `{ width, height, rgba }`。
- `encodeVadg(options)`：纯函数，从 RGBA 编码，可在 Node 中使用。必填 `width`、`height`、`rgba`，可选 `colorModel`、`colorDepth`、`alphaDepth`、`colorScheme`、`alphaScheme`、`layerOrder`、`lossy`、`jointPalette`（`0`/`'auto'`/`true`）。`jointPalette: 'auto'` 会在内存中同时构造双层盘与联合 RGBA 盘并按完整文件体积择小；一键 `encodeVadgAuto` 默认启用该机制。
- `encodeImageData(imageData, options?)`：自动选择颜色模型（≤256 色用 INDEXED）。
- **`encodeVadgAuto({ width, height, rgba })`**：一键自动编码。只输入解码后的 RGBA8888 字节流，编码器自动统计颜色 / Alpha 级数并将 ±2 内的相近色聚类，按聚类后的数量取最小位深（216 色 → 8 位 256 色调色盘；全不透明图去掉 Alpha 层；二值 Alpha → 1 位），调色盘固定 ADAPTIVE，再逐一组合合法的颜色 / Alpha 方案并实际编码，返回体积最小的 `.vadg` 字节。
- **`encodeVadgAutoDetailed(options)`**：同上，返回 `{ bytes, options, analysis, candidates }`，其中 `analysis` 含原始/聚类后的颜色与 Alpha 数、所选位深与方案、最终体积，`candidates` 列出每种方案组合的体积。
- **`analyzeAutoOptions(options)`**：只做分析不编码，返回将选择的选项与统计信息。
- **`encodeVadgOneClick(input, width?, height?, options?)`**：简化的一键转码入口，无需指定编码参数。直接传 ImageData / `{data,width,height}` / RGBA `Uint8Array`（或 3 字节 RGB 数组 + 宽高）即可；全不透明图走 RGB 调色盘，含 Alpha 图自动选择联合 RGBA 盘，按「透明 / 半透明 / 不透明」三类分流选色，并从 2 起按 2 的幂搜索满足画质目标的最小 `N` 与半透明槽数，最后在 S8 / S0 中取体积最小者。搜索不会低于**主色下限**：占图像 ≥3% 的每种颜色区域各需 1 项，另有全透明区域再加 1 项（例如两块大绿 + 白块 + 透明背景 → 最少 4 色）。默认画质目标为感知保真度 ≥0.925（定义见下），可通过 `options.quality` 调整；`options.maxColors`（默认 4096）限制搜索上限。大图先按步长采样选盘（最多 8192 像素），再在全图上复核画质，必要时逐档增大调色盘；搜索带 8 秒预算，避免照片级图片长时间无响应；候选最近色查找使用与线性扫描等价的 k-d 树加速。
- **`encodeVadgOneClickDetailed(...)`**：同上，返回 `{ bytes, analysis, candidates }`，`analysis` 含 `paletteType`（`RGB`/`RGBA`）、`joint`、实际画质、`maxColors`、`dominantColorFloor`、`semiColorCount`、实际盘内项数与半透明项数、所选方案和体积。
- **画质打分（编码端独立接口）**：`VADGEncoder.scoreRgbaQuality(original, reconstructed, width?, height?, options?)` 返回 0–1 的**感知保真度**：逐像素按 CIE Lab 色差换算，`fidelity = max(0, 1 - ΔE / 32)`，再取平均；半透明像素的色差按 Alpha 覆盖率缩放，并与 Alpha 差取较大者。明显还原错误的色块会拉低到 0，而不是被大面积正确像素平均掉（旧的平均绝对误差会把「四色块压成两绿」误评为 92%）。原始 typed array 需传宽高，ImageData / `{ data|rgba, width, height }` 可省略。解码入口 `VADG` 只负责按格式还原 RGBA，**不导出任何评分函数**；如需评估 `.vadg` 字节，调用方先 `decodeVadg(bytes)` 再交给编码端打分。`*Detailed` 版本返回 `{ quality, mae, maxError, samples, totalPixels }`，其中 `mae` 只作诊断。全透明像素（Alpha ≤ 8）的 RGB 不可见，只比较 Alpha；默认最多采样 65536 像素，`options.maxSamples` / `options.step`（强制采样步长）/ `options.transparentCutoff` / `options.tolerance`（默认 32，越大越宽松）可覆盖。一键搜索与查看器打分共用同一实现。
- 上述 `encodeVadgAuto` 系列与 C++ 的 `encodeVadgAuto` 判定逻辑逐一对应，相同像素输出逐字节一致的 `.vadg`；`encodeVadgOneClick` 是 JS 侧新增的画质驱动入口，不参与该一致性约束。
- `countUniqueColors(rgba, limit?)`：统计不同 RGB 颜色数。
- `vadgBlob(bytes)`、`downloadVadg(bytes, filename)`、`SCHEMES`、`VadgError`。

编码约束（与解码器一致）：S8 仅用于 INDEXED 两层（alpha 层、独立 RGB 索引颜色层、联合盘颜色层），该层 `filter` 必须为 0；非索引色模式与 `colorDepth=0` 时仍强制 S0。INDEXED 颜色数超过位深上限时用中位切分量化；alpha 按比例量化。

## 依赖与许可

本库零外部依赖，全部代码遵循项目根目录的 Apache-2.0 许可证。
