@echo off
rem 使用 zig c++ 构建（本机无 MSVC 时使用）
rem 关键：-Wl,--subsystem,windows 必须保留，否则启动会出现命令行黑框
setlocal
cd /d "%~dp0"
python -m ziglang c++ -std=c++17 -O2 -DUNICODE -D_UNICODE -DWIN32_LEAN_AND_MEAN ^
  -Wl,--subsystem,windows -o vadg_viewer.exe vadg_viewer.cpp ^
  -lgdiplus -lcomdlg32 -luser32 -lgdi32 -lshell32
if errorlevel 1 (
    echo 编译失败。
    exit /b 1
)
echo 已生成 vadg_viewer.exe（GUI 子系统，无控制台窗口）
endlocal
