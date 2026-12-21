#Requires -Version 5.1
<#
    SubVault 本机同步宿主 · 诊断脚本

    只读，不修改任何东西。把「浏览器为什么连不上宿主」需要的信息一次性打印出来：
      * 宿主文件、清单文件是否存在、清单内容是否正确
      * 注册表：HKCU / HKLM × 32 位 / 64 位视图 × 9 个浏览器键，逐项列出实际值
      * 企业策略 NativeMessagingUserLevelHosts / NativeHostsExecutablesLaunchDirectly
      * 文件是否带「来自其他计算机」标记（Mark-of-the-Web）
      * .NET Framework 版本
      * 直接启动宿主做一次 ping/pong

    用法：
      双击 diagnose-host.bat
      或 powershell -NoProfile -ExecutionPolicy Bypass -File .\diagnose-host.ps1
    把输出整段复制给开发者即可。
#>
[CmdletBinding()]
param(
    [string]$ExtensionId = '',
    [string]$InstallDir = ''
)

$ErrorActionPreference = 'Continue'
$HostName = 'com.subvault.sync'

function Write-Head([string]$text) {
    Write-Host ''
    Write-Host $text -ForegroundColor Cyan
    Write-Host ('-' * $text.Length) -ForegroundColor DarkCyan
}
function Write-Ok([string]$text) { Write-Host "  [OK] $text" -ForegroundColor Green }
function Write-Warn([string]$text) { Write-Host "  [!] $text" -ForegroundColor Yellow }
function Write-Bad([string]$text) { Write-Host "  [X] $text" -ForegroundColor Red }
function Write-Info([string]$text) { Write-Host "      $text" -ForegroundColor Gray }

$scriptRoot = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }

Write-Host ''
Write-Host 'SubVault 本机同步宿主 · 诊断' -ForegroundColor Cyan
Write-Host "  时间:     $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
Write-Host "  计算机:   $env:COMPUTERNAME"
Write-Host "  系统:     $([System.Environment]::OSVersion.VersionString)"
Write-Host "  当前用户: $([Security.Principal.WindowsIdentity]::GetCurrent().Name)"
Write-Host "  脚本目录: $scriptRoot"

$isAdmin = $false
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch { }
Write-Host "  管理员:   $isAdmin"

# ---------------------------------------------------------------- 扩展 ID
if (-not $ExtensionId) {
    $idFile = Join-Path $scriptRoot 'extension-id.txt'
    if (Test-Path -LiteralPath $idFile) {
        $ExtensionId = (Get-Content -LiteralPath $idFile -Raw).Trim()
    }
}
if (-not $ExtensionId) {
    Write-Warn '未提供扩展 ID，跳过 allowed_origins 检查（可用 -ExtensionId 指定）'
}

# ---------------------------------------------------------------- 文件
Write-Head '1. 宿主文件与清单'
if (-not $InstallDir) {
    $base = $env:LOCALAPPDATA
    if (-not $base) { $base = Join-Path $env:USERPROFILE 'AppData\Local' }
    $InstallDir = Join-Path $base 'SubVaultSync\host'
}
Write-Info "安装目录: $InstallDir"
$manifestPath = Join-Path $InstallDir "$HostName.json"
$hostPath = ''
if (Test-Path -LiteralPath $manifestPath) {
    Write-Ok "清单存在: $manifestPath"
    try {
        $parsed = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
        $hostPath = [string]$parsed.path
        if ($parsed.name -eq $HostName) { Write-Ok "name = $($parsed.name)" } else { Write-Bad "name 应为 $HostName，实际为 '$($parsed.name)'" }
        if ($parsed.type -eq 'stdio') { Write-Ok 'type = stdio' } else { Write-Bad "type 应为 stdio，实际为 '$($parsed.type)'" }
        if ($hostPath -and (Test-Path -LiteralPath $hostPath)) {
            Write-Ok "path 指向的宿主存在: $hostPath"
        } else {
            Write-Bad "path 指向的宿主不存在: '$hostPath'（安装目录被移动或被杀毒软件隔离）"
        }
        $origins = @($parsed.allowed_origins)
        if ($ExtensionId) {
            if ($origins -contains "chrome-extension://$ExtensionId/") {
                Write-Ok "allowed_origins 含当前扩展 ID"
            } else {
                Write-Bad "allowed_origins 不含 chrome-extension://$ExtensionId/，实际为: $($origins -join ', ')"
            }
        }
        # BOM 检测（多数浏览器能容忍，但值得记录）
        $bytes = [IO.File]::ReadAllBytes($manifestPath)
        if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
            Write-Warn '清单带 UTF-8 BOM（一般可用，但建议重新运行 install-host.bat 生成无 BOM 版本）'
        } else {
            Write-Ok '清单无 BOM'
        }
    } catch {
        Write-Bad "清单不是合法 JSON：$($_.Exception.Message)"
    }
} else {
    Write-Bad "清单不存在: $manifestPath（宿主没有安装到这个目录）"
    $alt = Join-Path $scriptRoot "$HostName.json"
    if (Test-Path -LiteralPath $alt) { Write-Info "但脚本目录里有清单: $alt（说明是就地注册 -NoCopy）" }
}

# Mark-of-the-Web
if ($hostPath -and (Test-Path -LiteralPath $hostPath)) {
    $zone = Get-Item -LiteralPath $hostPath -Stream Zone.Identifier -ErrorAction SilentlyContinue
    if ($zone) {
        Write-Warn '宿主文件带「来自其他计算机」标记（Zone.Identifier），Smart App Control 可能拒绝启动'
        Write-Info '修复：在 install-host.bat 里已自动 Unblock-File，或手动执行 Unblock-File <exe>'
    } else {
        Write-Ok '宿主文件无 Zone.Identifier 标记'
    }
}

# ---------------------------------------------------------------- .NET
Write-Head '2. .NET Framework'
$release = 0
try {
    $release = [int](Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -Name Release -ErrorAction Stop).Release
} catch { }
if ($release -ge 528040) {
    Write-Ok "Release = $release（≥ 528040，即 4.8）"
} elseif ($release -gt 0) {
    Write-Warn "Release = $release（低于 4.8，建议改用 Go 版宿主或安装 .NET Framework 4.8）"
} else {
    Write-Warn '未检测到 .NET Framework 4.x（Go 版宿主不受影响）'
}

# ---------------------------------------------------------------- 注册表
Write-Head '3. 注册表（配置单元 × 视图 × 浏览器）'
$browserKeys = @(
    @{ Label = 'Chrome'; Sub = 'Software\Google\Chrome\NativeMessagingHosts' },
    @{ Label = 'Chrome Beta'; Sub = 'Software\Google\Chrome Beta\NativeMessagingHosts' },
    @{ Label = 'Chrome Dev'; Sub = 'Software\Google\Chrome Dev\NativeMessagingHosts' },
    @{ Label = 'Edge'; Sub = 'Software\Microsoft\Edge\NativeMessagingHosts' },
    @{ Label = 'Edge Beta'; Sub = 'Software\Microsoft\Edge Beta\NativeMessagingHosts' },
    @{ Label = 'Edge Dev'; Sub = 'Software\Microsoft\Edge Dev\NativeMessagingHosts' },
    @{ Label = 'Brave'; Sub = 'Software\BraveSoftware\Brave-Browser\NativeMessagingHosts' },
    @{ Label = 'Brave Beta'; Sub = 'Software\BraveSoftware\Brave-Browser-Beta\NativeMessagingHosts' },
    @{ Label = 'Chromium'; Sub = 'Software\Chromium\NativeMessagingHosts' }
)
$views = @('Registry64', 'Registry32')

function Open-Base([string]$hive, [string]$viewName) {
    $h = switch ($hive) {
        'HKCU' { [Microsoft.Win32.RegistryHive]::CurrentUser }
        'HKLM' { [Microsoft.Win32.RegistryHive]::LocalMachine }
        default { [Microsoft.Win32.RegistryHive]::Users }
    }
    return [Microsoft.Win32.RegistryKey]::OpenBaseKey($h, [Microsoft.Win32.RegistryView]::$viewName)
}

$found = 0
$wrong = 0
foreach ($hive in @('HKCU', 'HKLM')) {
    foreach ($viewName in $views) {
        $base = $null
        try { $base = Open-Base $hive $viewName } catch { Write-Warn "$hive/$viewName 无法打开：$($_.Exception.Message)"; continue }
        try {
            foreach ($item in $browserKeys) {
                $key = $null
                try {
                    $key = $base.OpenSubKey("$($item.Sub)\$HostName")
                    $value = if ($key) { [string]$key.GetValue('') } else { '' }
                } catch {
                    $value = ''
                } finally {
                    if ($key) { $key.Close() }
                }
                if ($value) {
                    $found += 1
                    if ($manifestPath -and ($value -ne $manifestPath)) {
                        $wrong += 1
                        Write-Warn "$hive/$viewName/$($item.Label) -> $value（与当前安装目录不一致）"
                    } else {
                        Write-Ok "$hive/$viewName/$($item.Label) -> $value"
                    }
                } else {
                    Write-Info "$hive/$viewName/$($item.Label) -> （未注册）"
                }
            }
        } finally {
            $base.Close()
        }
    }
}
Write-Host ''
if ($found -eq 0) {
    Write-Bad '四种组合里都没有找到宿主登记：浏览器一定读不到（请重新运行 install-host.bat）'
} elseif ($wrong -gt 0) {
    Write-Warn "共 $found 个登记，其中 $wrong 个指向别处（旧的安装位置）"
} else {
    Write-Ok "共 $found 个登记，全部指向当前清单"
}

# ---------------------------------------------------------------- 策略
Write-Head '4. 企业策略'
$policyFound = $false
foreach ($policy in @(
        @{ Name = 'Chrome'; Sub = 'SOFTWARE\Policies\Google\Chrome' },
        @{ Name = 'Edge'; Sub = 'SOFTWARE\Policies\Microsoft\Edge' })) {
    foreach ($viewName in $views) {
        $base = $null
        try { $base = Open-Base 'HKLM' $viewName } catch { continue }
        try {
            $key = $base.OpenSubKey($policy.Sub)
            if (-not $key) { continue }
            try {
                foreach ($valueName in @('NativeMessagingUserLevelHosts', 'NativeHostsExecutablesLaunchDirectly')) {
                    $value = $key.GetValue($valueName)
                    if ($null -eq $value) { continue }
                    $policyFound = $true
                    $shown = "$($policy.Name)/$viewName/$valueName = $value"
                    if ($valueName -eq 'NativeMessagingUserLevelHosts' -and [int]$value -eq 0) {
                        Write-Bad "$shown（用户级宿主被禁用：浏览器只认 HKLM，必须用管理员权限安装）"
                    } else {
                        Write-Warn $shown
                    }
                }
            } finally { $key.Close() }
        } finally { $base.Close() }
    }
}
if (-not $policyFound) { Write-Ok '没有发现会拦截 Native Messaging 的相关策略' }

# ---------------------------------------------------------------- ping
Write-Head '5. 宿主自检（ping/pong）'
if (-not $hostPath -or -not (Test-Path -LiteralPath $hostPath)) {
    Write-Bad '宿主文件不存在，跳过自检'
} else {
    $probeScript = {
        param([string]$exePath)
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $exePath
        $psi.UseShellExecute = $false
        $psi.RedirectStandardInput = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        try {
            $payload = [Text.Encoding]::UTF8.GetBytes('{"type":"ping","id":1}')
            $frame = New-Object byte[] (4 + $payload.Length)
            [BitConverter]::GetBytes([int]$payload.Length).CopyTo($frame, 0)
            $payload.CopyTo($frame, 4)
            $proc.StandardInput.BaseStream.Write($frame, 0, $frame.Length)
            $proc.StandardInput.BaseStream.Flush()
            $header = New-Object byte[] 4
            $offset = 0
            while ($offset -lt 4) {
                $n = $proc.StandardOutput.BaseStream.Read($header, $offset, 4 - $offset)
                if ($n -le 0) { return 'NO_RESPONSE' }
                $offset += $n
            }
            $size = [BitConverter]::ToInt32($header, 0)
            if ($size -le 0 -or $size -gt 1048576) { return "BAD_SIZE:$size" }
            $body = New-Object byte[] $size
            $offset = 0
            while ($offset -lt $size) {
                $n = $proc.StandardOutput.BaseStream.Read($body, $offset, $size - $offset)
                if ($n -le 0) { return 'TRUNCATED' }
                $offset += $n
            }
            return ([Text.Encoding]::UTF8.GetString($body))
        } catch {
            return "LAUNCH_ERROR:$($_.Exception.Message)"
        } finally {
            try { if (-not $proc.HasExited) { $proc.Kill() } } catch { }
            try { $proc.Dispose() } catch { }
        }
    }
    $result = 'TIMEOUT'
    $job = $null
    try {
        $job = Start-Job -ScriptBlock $probeScript -ArgumentList $hostPath
        if (Wait-Job -Job $job -Timeout 15) { $result = (Receive-Job -Job $job) -join '' }
    } catch {
        $result = "JOB_ERROR:$($_.Exception.Message)"
    } finally {
        if ($job) {
            try { Stop-Job -Job $job -ErrorAction SilentlyContinue } catch { }
            try { Remove-Job -Job $job -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
    if ($result -match 'pong') {
        Write-Ok "宿主响应正常：$result"
    } elseif ($result -eq 'TIMEOUT') {
        Write-Bad '15 秒内没有响应（被杀毒软件拦截、缺少 .NET，或宿主崩溃）'
    } elseif ($result -like 'LAUNCH_ERROR:*') {
        Write-Bad "无法启动宿主：$($result.Substring(13))"
    } elseif ($result -eq 'NO_RESPONSE') {
        Write-Bad '宿主启动了但没有任何输出（文件损坏或被拦截）'
    } else {
        Write-Warn "自检结果：$result"
    }
}

# ---------------------------------------------------------------- 数据目录
Write-Head '6. 宿主数据目录'
foreach ($candidate in @(
        (Join-Path $env:LOCALAPPDATA 'SubVaultSync'),
        (Join-Path $InstallDir 'data'))) {
    if (-not $candidate) { continue }
    $state = Join-Path $candidate 'state.json'
    if (Test-Path -LiteralPath $state) {
        $size = (Get-Item -LiteralPath $state).Length
        Write-Ok "$state（$size 字节）"
    } else {
        Write-Info "$candidate（无 state.json）"
    }
}

Write-Host ''
Write-Host '诊断结束。请把以上输出整段复制给开发者。' -ForegroundColor Cyan
Write-Host ''
