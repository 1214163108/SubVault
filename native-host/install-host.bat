@echo off
setlocal
chcp 65001 >nul 2>&1
title SubVault 本机同步宿主 · 安装

rem 双击入口：自动解除「来自 Internet」的文件锁定，并以 Bypass 执行策略
rem 运行 install-host.ps1，避免出现「无法加载文件，未对文件进行数字签名」
rem 或「在此系统上禁止运行脚本」。
rem
rem 需要管理员权限时，脚本内部会自动弹出 UAC；也可以在「以管理员身份运行」
rem 下双击本文件。

set "HERE=%~dp0"
if "%HERE:~-1%"=="\" set "HERE=%HERE:~0,-1%"

if not exist "%HERE%\install-host.ps1" (
    echo [X] 找不到 install-host.ps1，请确认已完整解压压缩包。
    echo     当前目录: %HERE%
    pause
    exit /b 2
)

echo 正在准备安装...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Get-ChildItem -LiteralPath '%HERE%' -Filter *.ps1 | Unblock-File -ErrorAction SilentlyContinue; Get-ChildItem -LiteralPath '%HERE%' -Filter *.exe | Unblock-File -ErrorAction SilentlyContinue" >nul 2>&1

powershell -NoProfile -ExecutionPolicy Bypass -File "%HERE%\install-host.ps1" %*
set "CODE=%ERRORLEVEL%"

echo.
if "%CODE%"=="0" (
    echo 安装完成。
) else (
    echo 安装失败，退出码 %CODE%。请查看上面的提示。
)
echo.
pause
exit /b %CODE%
