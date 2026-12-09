# VADG JavaScript 示例 / 工程目录

本目录存放**需要 Node 运行或部署的部分**：构建脚本、测试与查看 / 转码页面。可被引用的库文件（ESM 入口、源码、两个压缩单文件）位于 `../codec-lib/`，其 API 说明见 `../codec-lib/README.md`。

## 目录内容

| 路径 | 内容 |
| --- | --- |
| `package.json` | npm 工程配置：`test` / `build` 脚本（私有，不作为 npm 包发布） |
| `test/` | Node 测试：解码、编码、端到端往返与错误路径 |
| `viewer/viewer.html` | 可直接双击打开的查看 / 转码页面，配套 `viewer.bundle.js`，无需本地服务器 |
| `viewer/viewer-entry.js` | 页面源码，引用 `../../codec-lib/` 的 ESM 入口，由 esbuild 打包为 `viewer.bundle.js` |
| `viewer/viewer-i18n.js` | 多语言字典与切换逻辑（联合国 6 语言），已打进 `viewer.bundle.js` |

## 构建与测试

在本目录执行（需要 Node 18+；`build` 用 `npx` 联网获取 esbuild 0.25.12）：

```bash
npm test        # 解码 + 编码 + 端到端测试
npm run build   # 重建三个 min 文件与 viewer.bundle.js
```

`npm run build` 会：

1. 把 `../codec-lib/index.js` 打包压缩为 `../codec-lib/vadg-decode.min.js`（全局 `VADG`，仅解码）；
2. 把 `../codec-lib/encode.js` 打包压缩为 `../codec-lib/vadg-encode.min.js`（全局 `VADGEncoder`，仅编码）；
3. 把 `../codec-lib/all.js` 打包压缩为 `../codec-lib/vadg-all.min.js`（同时暴露 `VADG` 与 `VADGEncoder`）；
4. 把 `viewer/viewer-entry.js` 打包为 `viewer/viewer.bundle.js`（IIFE，供页面直接引用）。

测试覆盖 S0/S8、1–16 bit、滤波兼容、层顺序、调色盘量化的编码→解码往返比对，以及退役/未定义方案编号被拒绝的校验。

## 查看 / 转码页面

直接双击 **`viewer/viewer.html`**（无需本地服务器）：打开 `.vadg` 查看，或打开 PNG / JPEG / WebP 等图片后转码下载；还能导出 PNG。编码参数与文件信息按 **RGB 层 / Alpha 层 / 文件信息** 三列并排放在预览图上方，每层可独立选择位深、压缩方案与调色盘选取方式；扫描线滤波不再作为界面选项：

- 位深可选 **1–16 bit**，下拉框直接显示色数/级数（如 `4 bit（16 色）`、`8 bit（256 色）`）；
- 编码参数横排放在预览区上方，RGB 层、Alpha 层与文件信息三个 groupbox 并列；文件来源、尺寸、位深、方案、大小与状态提示集中显示在第三列，预览图位于其下方；
- 调色盘方式参考 Photoshop：Adaptive（中位切分，独立双盘默认）/ Selective（频率优先）/ Perceptual（感知加权）/ Dither（自适应 + Floyd-Steinberg 抖动），与 C++ 查看器一致；调色盘按 RGB 空间邻近顺序（Morton Z-order）排列以提升压缩率，选中的调色盘在下方以小格子预览，格子数等于位深色数，RGB 层按实际颜色填充、Alpha 层按黑→白灰度填充并使用更小的格子；
- 非索引色模式与索引色模式均可设置位深（前者为每通道位深，后者为索引位深），非索引色模式下调色盘禁用；扫描线滤波由编码端按方案自动决定（当前方案均使用 None）；
- 调整位深、压缩方案或调色盘方式会即时重新编码并绘制到预览区，顶部徽标实时显示 VADG 文件大小（KB）。

两层均使用 VADG 自带的位深与调色盘控件；打开 `.vadg` 时，文件记录的方案会回填到对应下拉框。

页面内置一个 `.vadg` 样例，也支持拖拽。调色盘提取函数 `extractColorPalette` / `extractAlphaPalette` 在 `../codec-lib/` 中公开，可供其他页面复用。

**多语言**：页面支持联合国 6 种工作语言——中文、English、Français、Русский、Español、العربية。首次打开按浏览器 / 系统语言自动选择，也可用页面顶部的「语言 / Language」下拉框手动切换，选择会保存到本地（localStorage）。阿拉伯语会自动切换为从右到左（RTL）布局。语言字典与切换逻辑在 `viewer-i18n.js`，修改文案后需重新打包。

页面使用的是已打包的 `viewer.bundle.js`；修改 `viewer-entry.js` 或 `viewer-i18n.js` 后需重新运行 `npm run build:viewer`。
