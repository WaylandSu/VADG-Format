@echo off
rem ===================================================================
rem  VADG 图片生成工具 - 命令行构建脚本 (MSVC)
rem  用法：在 "Developer Command Prompt for VS" 中运行 build.bat
rem  产物：vadg_viewer.exe
rem ===================================================================

setlocal
cd /d "%~dp0"

where cl >nul 2>nul
if errorlevel 1 (
    echo [错误] 未找到 cl.exe。请从 "Developer Command Prompt for VS" 运行本脚本，
    echo        或先执行 vcvars64.bat / vcvars32.bat。
    exit /b 1
)

echo [1/2] 编译...
cl /nologo /std:c++17 /EHsc /O2 /MD /DUNICODE /D_UNICODE /DWIN32_LEAN_AND_MEAN ^
   /D_CRT_SECURE_NO_WARNINGS /Fo:vadg_viewer.obj /Fe:vadg_viewer.exe vadg_viewer.cpp ^
   /link /SUBSYSTEM:WINDOWS gdiplus.lib comdlg32.lib user32.lib gdi32.lib shell32.lib
if errorlevel 2 (
    echo [错误] 编译失败。
    exit /b 2
)

echo [2/2] 完成：%~dp0vadg_viewer.exe
echo 请确认 vadg.dll 与 exe 位于同一目录。
endlocal
