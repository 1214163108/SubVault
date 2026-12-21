@echo off
setlocal
chcp 65001 >nul 2>&1
title SubVault 本机同步宿主 · 卸载

set "HERE=%~dp0"
if "%HERE:~-1%"=="\" set "HERE=%HERE:~0,-1%"

if not exist "%HERE%\uninstall-host.ps1" (
    echo [X] 找不到 uninstall-host.ps1
    pause
    exit /b 2
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Get-ChildItem -LiteralPath '%HERE%' -Filter *.ps1 | Unblock-File -ErrorAction SilentlyContinue" >nul 2>&1

powershell -NoProfile -ExecutionPolicy Bypass -File "%HERE%\uninstall-host.ps1" %*
set "CODE=%ERRORLEVEL%"

echo.
if not "%CODE%"=="0" echo 卸载过程有问题，退出码 %CODE%。
pause
exit /b %CODE%
