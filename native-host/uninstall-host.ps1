#Requires -Version 5.1
<#
    SubVault 本机同步宿主卸载脚本（Windows 10/11）

    默认只注销注册表，保留同步数据；加 -RemoveData 才会删除密码库文件。
    与 install-host.ps1 对应：卸载 9 个浏览器入口，并清理安装时复制到
    %LOCALAPPDATA%\SubVaultSync\host 的程序文件（数据目录是它的上一级，
    因此删程序不会碰到 state.json）。

    用法：
      powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-host.ps1
      powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-host.ps1 -RemoveData
      双击 uninstall-host.bat 也可以
#>
[CmdletBinding()]
param(
    # 与 install-host.ps1 的 -InstallDir 对应；留空 = %LOCALAPPDATA%\SubVaultSync\host
    [string]$InstallDir = '',

    [switch]$RemoveData
)

$ErrorActionPreference = 'Stop'

$HostName = 'com.subvault.sync'
$browserKeys = @(
    'Software\Google\Chrome\NativeMessagingHosts',
    'Software\Google\Chrome Beta\NativeMessagingHosts',
    'Software\Google\Chrome Dev\NativeMessagingHosts',
    'Software\Microsoft\Edge\NativeMessagingHosts',
    'Software\Microsoft\Edge Beta\NativeMessagingHosts',
    'Software\Microsoft\Edge Dev\NativeMessagingHosts',
    'Software\BraveSoftware\Brave-Browser\NativeMessagingHosts',
    'Software\BraveSoftware\Brave-Browser-Beta\NativeMessagingHosts',
    'Software\Chromium\NativeMessagingHosts'
)

Write-Host ''
Write-Host 'SubVault 本机同步宿主 · 卸载' -ForegroundColor Cyan

# 与 install-host.ps1 对齐：安装时写入了 HKCU/HKLM 两个配置单元 × 32/64 位两个视图，
# 卸载必须同样逐个清理，否则「卸载后重装仍是旧路径」或「卸载了却还连得上」。
$views = @('Registry64', 'Registry32')

function Get-RegBaseKey([string]$root, [string]$viewName) {
    $hive = switch ($root) {
        'HKCU' { [Microsoft.Win32.RegistryHive]::CurrentUser }
        default { [Microsoft.Win32.RegistryHive]::LocalMachine }
    }
    $view = [Microsoft.Win32.RegistryView]::$viewName
    return [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
}

$removed = 0
$failed = 0
foreach ($root in @('HKCU', 'HKLM')) {
    foreach ($viewName in $views) {
        foreach ($subKey in $browserKeys) {
            try {
                $base = Get-RegBaseKey $root $viewName
                try {
                    $existing = $base.OpenSubKey("$subKey\$HostName")
                    if (-not $existing) { continue }
                    $existing.Close()
                    $base.DeleteSubKeyTree("$subKey\$HostName")
                    Write-Host "  [OK] 已注销 $root/$viewName/$subKey" -ForegroundColor Green
                    $removed += 1
                } finally {
                    $base.Close()
                }
            } catch {
                Write-Host "  [X] 注销 $root/$viewName/$subKey 失败：$($_.Exception.Message)" -ForegroundColor Red
                $failed += 1
            }
        }
    }
}
if ($removed -eq 0) {
    Write-Host '  没有找到任何已注册的入口（可能已经卸载过）。' -ForegroundColor Yellow
}
if ($failed -gt 0) {
    Write-Host '  提示：HKLM 下的入口需要管理员权限才能删除，请用管理员身份重新运行本脚本。' -ForegroundColor Yellow
}

# 删除安装时复制的程序文件。
# 注意：如果用户目录不可写，宿主会回退到 <程序目录>\data 保存密码库。
# 这种情况下直接删目录会把密码库一起删掉，所以先把数据搬回用户目录。
$dataRoot = Join-Path $env:LOCALAPPDATA 'SubVaultSync'
if ($InstallDir) {
    $hostDir = $InstallDir
} else {
    $hostDir = Join-Path $dataRoot 'host'
}

# 宿主由浏览器按需拉起，卸载时可能仍在运行；先停掉从安装目录启动的进程，
# 否则删目录会报 "Access to the path ... is denied"。
foreach ($proc in (Get-Process -Name 'SubVaultSync' -ErrorAction SilentlyContinue)) {
    try {
        if ($proc.Path -and $proc.Path.StartsWith($hostDir, [StringComparison]::OrdinalIgnoreCase)) {
            Stop-Process -Id $proc.Id -Force -ErrorAction Stop
            Write-Host "  [OK] 已停止运行中的宿主 (PID $($proc.Id))" -ForegroundColor Green
        }
    } catch {
        # 无权限读取 Path 或进程已退出
    }
}
Start-Sleep -Milliseconds 300

if (Test-Path -LiteralPath $hostDir) {
    $fallbackData = Join-Path $hostDir 'data'
    if (Test-Path -LiteralPath $fallbackData) {
        $jsonFiles = @(Get-ChildItem -LiteralPath $fallbackData -Filter '*.json' -File -ErrorAction SilentlyContinue)
        if ($jsonFiles.Count -gt 0) {
            Write-Host "  [!] 发现宿主回退目录中的密码库数据（$($jsonFiles.Count) 个文件），先移动到 $dataRoot" -ForegroundColor Yellow
            foreach ($file in $jsonFiles) {
                $target = Join-Path $dataRoot $file.Name
                if (Test-Path -LiteralPath $target) {
                    Write-Host "  [–] 保留现有 $($file.Name)，跳过回退副本" -ForegroundColor DarkYellow
                    continue
                }
                try {
                    Move-Item -LiteralPath $file.FullName -Destination $target -Force
                    Write-Host "  [OK] 已移出 $($file.Name)" -ForegroundColor Green
                } catch {
                    Write-Host "  [X] 移动 $($file.Name) 失败：$($_.Exception.Message)" -ForegroundColor Red
                }
            }
        }
    }
    try {
        Remove-Item -LiteralPath $hostDir -Recurse -Force
        Write-Host "  [OK] 已删除程序目录 $hostDir" -ForegroundColor Green
    } catch {
        Write-Host "  [!] 删除 $hostDir 失败（可能宿主仍在运行）：$($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host "      请关闭浏览器后手动删除该目录，或重新运行本脚本。"
    }
}

if ($RemoveData) {
    Write-Host ''
    Write-Host '删除同步数据（密码库密文、设备绑定）…' -ForegroundColor Yellow
    if (Test-Path -LiteralPath $dataRoot) {
        try {
            Remove-Item -LiteralPath $dataRoot -Recurse -Force
            Write-Host "  [OK] 已删除 $dataRoot" -ForegroundColor Green
        } catch {
            Write-Host "  [X] 删除 $dataRoot 失败：$($_.Exception.Message)" -ForegroundColor Red
        }
    }
    $legacyData = Join-Path $PSScriptRoot 'data'
    if (Test-Path -LiteralPath $legacyData) {
        try {
            Remove-Item -LiteralPath $legacyData -Recurse -Force
            Write-Host "  [OK] 已删除旧数据目录 $legacyData" -ForegroundColor Green
        } catch {
            Write-Host "  [X] 删除 $legacyData 失败：$($_.Exception.Message)" -ForegroundColor Red
        }
    }
    Write-Host '  注意：各浏览器扩展里的本地密码库不会被删除。' -ForegroundColor Yellow
} else {
    Write-Host ''
    Write-Host '同步数据已保留（含密码库密文与设备绑定）。' -ForegroundColor Yellow
    Write-Host '如需一并删除：uninstall-host.ps1 -RemoveData'
}

Write-Host ''
Write-Host '卸载完成。请重启浏览器，并在 chrome://extensions 中移除 SubVault 扩展。'
