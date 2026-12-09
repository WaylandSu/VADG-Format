# win-x64 / dynamic / decode-only

本变体已提供预编译二进制（MinGW-w64 GCC 16.2，Release，x64，仅依赖系统 KERNEL32.dll 与 msvcrt.dll）。

## 文件

- `vadg_codec.h`
- `vadg_decode.def`
- `vadg_decode.dll`
- `vadg_decode.lib`

## 使用要点

- 仅解码：头文件隐藏 `encodeVadg` / `VadgEncodeParams`，只导出 6 个解码 / 查询 API。
- 动态库：运行时把 `vadg_decode.dll` 放在 exe 同目录或加入 PATH；`vadg_decode.lib` 是导入库，`.def` 可用于 MSVC `lib /DEF:` 重建。
- 全部产物已通过 `vadg_test` 往返自测（54 项检查，0 失败），并用独立链接程序验证 encode→decode 像素 diff=0。

## 重新构建

```bash
cmake -S C_C++/codec-lib -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DVADG_DECODE_ONLY=ON -DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++.exe
cmake --build build
```
