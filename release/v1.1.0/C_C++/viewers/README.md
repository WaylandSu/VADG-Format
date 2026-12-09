# Win32 Viewer（预编译）

本目录提供无需编译即可运行的 VADG 图片生成 / 查看工具，源码位于
`C_C++/usage-demo/viewer-vc/vadg_viewer.cpp`。

| 目录 | 说明 |
| --- | --- |
| `win-x64/vadg_viewer.exe` | 64 位 viewer，与同目录 `vadg.dll` 配套 |
| `win-x86/vadg_viewer.exe` | 32 位 viewer，与同目录 `vadg.dll` 配套 |

每个目录内已放入对应架构的 `vadg.dll` 与 `vadg_codec.h`，把整个目录复制到任意位置即可运行，
不需要安装 VC++ 运行库。

## Alpha 位深

RGB 与 Alpha 位深下拉框的**第一项**均为「0 位（无 Alpha 层）」：

- INDEXED 模型：可选 0–16 bit。
- 非索引色模式：Alpha 只保留 0 bit（无层）与 8 bit（固定）两项。

选择 0 bit 时编码器不会写入 `ALF_PLT` / `ALF_LYR` 块，解码结果中所有像素为不透明，
文件体积相应减小。Alpha 压缩方案下拉框会随 0 bit 自动禁用。

所选调色盘方式现在会真正传入编码器（`VadgEncodeParams.reserved[0/1]`），预览色块也来自编码器实际使用的调色盘。因此与 JavaScript viewer 使用相同选项时，两端生成的 `.vadg` 逐字节一致。

## 自动优化生成

界面上的「自动优化生成 ...」按钮忽略手动选项，直接调用 DLL 的 `encodeVadgAuto`：编码器全图统计颜色 / Alpha 级数，聚类 ±2 内的相近色后取最小位深（216 色 → 8 位调色盘；全不透明图去掉 Alpha 层），调色盘固定 ADAPTIVE，再穷举合法的颜色 / Alpha 方案组合，取体积最小者。保存后的提示框会显示检测到的颜色数、所选位深、方案与最终体积。该按钮需要 `vadg.dll` 导出 `encodeVadgAuto`（完整版包含，仅解码版不包含）。

源码中的 Qt viewer（`C_C++/usage-demo/viewer-qt/main.cpp`）界面行为一致（含自动优化按钮），未预编译。
