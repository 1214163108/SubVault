#Requires -Version 5.1
<#
    SubVault 本机同步宿主安装脚本（Windows 10/11）

    设计要点（为什么不是简单的几条注册表命令）：
      * 宿主程序会被复制到稳定的用户目录，而不是注册下载/解压目录里的 exe。
        否则用户清理 Downloads、移动文件夹或 OneDrive 重定向后，
        Chrome 仍然指向一个已经不存在的路径，表现为「装了但连不上」。
      * 清单文件用无 BOM 的 UTF-8 写入（BOM 虽然多数浏览器能容忍，
        但部分版本的策略校验会拒绝，且没有收益）。
      * 默认只写 HKCU（当前用户），不需要管理员权限。若当前用户注册表
        写入失败，脚本会自动提权重试一次；提权后会通过 HKEY_USERS\<原用户 SID>
        写回「发起安装的那个用户」的注册表，避免提权成别的管理员账号时
        把配置写进错误的用户配置单元。
      * 安装后逐项回读校验（注册表值、清单 JSON、宿主文件是否存在），
        任何一项失败都会以非 0 退出码结束并打印原因，不会「看起来成功了」。

    用法：
      powershell -NoProfile -ExecutionPolicy Bypass -File .\install-host.ps1
      powershell -NoProfile -ExecutionPolicy Bypass -File .\install-host.ps1 -ExtensionId <32位扩展ID>
      powershell -NoProfile -ExecutionPolicy Bypass -File .\install-host.ps1 -NoCopy   # 就地注册，不复制
      双击 install-host.bat 也可以（会自动绕过执行策略并解除文件锁定）
#>
[CmdletBinding()]
param(
    # 扩展 ID；留空时读取同目录的 extension-id.txt。
    [string]$ExtensionId = '',

    # 注册到哪个用户。留空 = 当前用户。
    [string]$TargetSid = '',

    # 宿主文件复制到的目录。留空 = %LOCALAPPDATA%\SubVaultSync\host。
    [string]$InstallDir = '',

    # 就地注册（不复制文件），适合便携/自编译场景。
    [switch]$NoCopy,

    # 立即提权（默认只在需要时自动提权）。
    [switch]$Elevate,

    # 强制只注册 HKLM（系统级）。用于企业策略禁止用户级宿主的机器。
    [switch]$SystemLevel,

    # 跳过 ping 自检（只写注册表）。仅在自检环境受限、想手动验证时使用。
    [switch]$NoSelfCheck,

    # 内部使用：标记当前进程已经提权，避免无限重启。
    [switch]$Elevated
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$HostName = 'com.subvault.sync'
$ScriptPath = if ($PSCommandPath) { $PSCommandPath } else { $MyInvocation.MyCommand.Path }
$problems = New-Object System.Collections.Generic.List[string]
$notes = New-Object System.Collections.Generic.List[string]

function Write-Step([string]$text) { Write-Host "  $text" }
function Write-Ok([string]$text) { Write-Host "  [OK] $text" -ForegroundColor Green }
function Write-Warn([string]$text) { Write-Host "  [!] $text" -ForegroundColor Yellow }
function Write-Bad([string]$text) { Write-Host "  [X] $text" -ForegroundColor Red }

function Get-ScriptRoot {
    if ($PSScriptRoot) { return $PSScriptRoot }
    if ($MyInvocation.MyCommand.Path) { return (Split-Path -Parent $MyInvocation.MyCommand.Path) }
    return (Get-Location).Path
}

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-CurrentSid {
    return [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
}

function Restart-Elevated([string[]]$extraArgs) {
    $scriptPath = $ScriptPath
    if (-not $scriptPath) { $scriptPath = Join-Path (Get-ScriptRoot) 'install-host.ps1' }
    $argList = New-Object System.Collections.Generic.List[string]
    $argList.Add('-NoProfile')
    $argList.Add('-ExecutionPolicy'); $argList.Add('Bypass')
    $argList.Add('-File'); $argList.Add("`"$scriptPath`"")
    foreach ($item in $extraArgs) { $argList.Add($item) }
    $argList.Add('-Elevated')
    Write-Host '需要管理员权限，正在请求提权…' -ForegroundColor Yellow
    $process = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList $argList -Verb RunAs -PassThru -Wait
    return $process.ExitCode
}

# --------------------------------------------------------------------------
# 0. 基本检查
# --------------------------------------------------------------------------
$root = Get-ScriptRoot
$isAdmin = Test-Administrator
$currentSid = Get-CurrentSid

Write-Host ''
Write-Host 'SubVault 本机同步宿主 · 安装' -ForegroundColor Cyan
Write-Host "  来源目录: $root"
Write-Host "  当前用户: $([Security.Principal.WindowsIdentity]::GetCurrent().Name)"
Write-Host "  管理员:   $isAdmin"

if ($Elevate -and -not $isAdmin -and -not $Elevated) {
    $elevateArgs = @()
    if ($ExtensionId) { $elevateArgs += @('-ExtensionId', $ExtensionId) }
    if ($InstallDir) { $elevateArgs += @('-InstallDir', "`"$InstallDir`"") }
    if ($NoCopy) { $elevateArgs += '-NoCopy' }
    $elevateArgs += @('-TargetSid', $currentSid)
    $code = Restart-Elevated $elevateArgs
    exit $code
}

# 扩展 ID：命令行优先，其次 extension-id.txt，最后尝试从 manifest.json 的 key 推导不可行，直接报错。
if (-not $ExtensionId) {
    $idFile = Join-Path $root 'extension-id.txt'
    if (Test-Path -LiteralPath $idFile) {
        $ExtensionId = (Get-Content -LiteralPath $idFile -Raw).Trim()
    }
}
$ExtensionId = ($ExtensionId -replace '\s', '')
if ($ExtensionId -notmatch '^[a-p]{32}$') {
    Write-Bad "扩展 ID 无效：'$ExtensionId'（应为 32 位 a-p 字符）"
    Write-Host '  可执行: install-host.ps1 -ExtensionId <你的扩展ID>'
    exit 2
}

# 宿主可执行文件：优先 .NET 版，其次 Go 版。
$sourceExe = $null
foreach ($candidate in @('SubVaultSync.exe', 'subvault-sync-windows-amd64.exe')) {
    $path = Join-Path $root $candidate
    if (Test-Path -LiteralPath $path) { $sourceExe = $path; break }
}
if (-not $sourceExe) {
    Write-Bad '当前目录找不到 SubVaultSync.exe 或 subvault-sync-windows-amd64.exe'
    Write-Host '  请确认解压完整，且不要只解压安装脚本。'
    exit 2
}
Write-Ok "宿主程序: $sourceExe"

# .NET Framework 4.8 检查（仅 .NET 版宿主需要）
if ([IO.Path]::GetFileName($sourceExe) -eq 'SubVaultSync.exe') {
    $release = 0
    try {
        $release = [int](Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -Name Release -ErrorAction Stop).Release
    } catch {
        $release = 0
    }
    if ($release -lt 528040) {
        Write-Warn '未检测到 .NET Framework 4.8（Windows 11 通常自带）。若启动失败请改用 Go 版宿主。'
    }
}

# --------------------------------------------------------------------------
# 1. 复制到稳定目录
# --------------------------------------------------------------------------
if ($NoCopy) {
    $installRoot = $root
    Write-Step '就地注册（-NoCopy），请勿删除或移动本目录。'
} else {
    if (-not $InstallDir) {
        $base = $env:LOCALAPPDATA
        if (-not $base) { $base = Join-Path $env:USERPROFILE 'AppData\Local' }
        $InstallDir = Join-Path $base 'SubVaultSync\host'
    }
    $installRoot = $InstallDir
    try {
        New-Item -ItemType Directory -Path $installRoot -Force | Out-Null
        $destExe = Join-Path $installRoot ([IO.Path]::GetFileName($sourceExe))

        # 已安装的旧宿主可能正被浏览器占用，直接覆盖会报
        # "being used by another process"。先停掉从该目录启动的宿主再复制；
        # 扩展会在下次同步时自动重连，不需要用户手动处理。
        for ($attempt = 0; $attempt -lt 5; $attempt += 1) {
            $blocking = @()
            foreach ($procName in @('SubVaultSync', 'subvault-sync-windows-amd64', 'subvault-sync')) {
                foreach ($proc in (Get-Process -Name $procName -ErrorAction SilentlyContinue)) {
                    try {
                        if ($proc.Path -and ($proc.Path -ieq $destExe)) { $blocking += $proc }
                    } catch {
                        # 无权限读取 Path 时跳过
                    }
                }
            }
            if ($blocking.Count -eq 0) { break }
            if ($attempt -eq 0) {
                Write-Step "检测到旧宿主正在运行，先停止 $($blocking.Count) 个进程…"
            }
            foreach ($proc in $blocking) {
                try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop } catch { }
            }
            Start-Sleep -Milliseconds 400
        }

        Copy-Item -LiteralPath $sourceExe -Destination $destExe -Force
        foreach ($extra in @('extension-id.txt', 'README.txt')) {
            $from = Join-Path $root $extra
            if (Test-Path -LiteralPath $from) {
                Copy-Item -LiteralPath $from -Destination (Join-Path $installRoot $extra) -Force
            }
        }
        # 从 GitHub 下载的 zip 解压出来的 exe 带有「来自其他计算机」标记（Zone.Identifier）。
        # 复制会连同该备用数据流一起复制，Windows 11 的 Smart App Control / 附件管理器
        # 可能因此拒绝启动宿主，浏览器只会报「Failed to start native messaging host」。
        try {
            Unblock-File -LiteralPath $destExe -ErrorAction Stop
            Write-Ok '已解除宿主的「来自其他计算机」标记'
        } catch {
            Write-Warn "解除文件锁定失败（通常不影响使用）：$($_.Exception.Message)"
        }
        Write-Ok "已复制宿主到: $installRoot"
    } catch {
        $problems.Add("复制宿主到 $installRoot 失败：$($_.Exception.Message)")
        Write-Bad $problems[$problems.Count - 1]
        if (-not $isAdmin -and -not $Elevated) {
            Write-Host '  尝试提权后重试…' -ForegroundColor Yellow
            $elevateArgs = @('-ExtensionId', $ExtensionId, '-TargetSid', $currentSid)
            if ($InstallDir) { $elevateArgs += @('-InstallDir', "`"$InstallDir`"") }
            $code = Restart-Elevated $elevateArgs
            exit $code
        }
        exit 3
    }
}
$hostPath = Join-Path $installRoot ([IO.Path]::GetFileName($sourceExe))

# --------------------------------------------------------------------------
# 2. 写清单（无 BOM UTF-8）
# --------------------------------------------------------------------------
$manifestPath = Join-Path $installRoot "$HostName.json"
$manifest = [ordered]@{
    name            = $HostName
    description     = 'SubVault local encrypted vault sync host'
    path            = $hostPath
    type            = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
try {
    $json = $manifest | ConvertTo-Json -Depth 4
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($manifestPath, $json, $utf8NoBom)
    Write-Ok "清单: $manifestPath"
} catch {
    Write-Bad "写入清单失败：$($_.Exception.Message)"
    exit 3
}

# --------------------------------------------------------------------------
# 3. 注册表
# --------------------------------------------------------------------------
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

# Windows 11 上有两类「注册写成功、浏览器却读不到」的情况，这里都必须覆盖：
#   1) 企业/安全基线把 NativeMessagingUserLevelHosts 设为 0 时，浏览器只认 HKLM，
#      写在 HKCU 的注册会被静默忽略；
#   2) 32 位与 64 位进程看到的注册表视图不同，PowerShell 自身的位数决定默认写哪一侧。
# 所以这里不用 HKCU: 驱动器，而是显式按「配置单元 × 视图」用 .NET 打开后写入。
$views = @('Registry64', 'Registry32')

function Get-RegBaseKey([string]$root, [string]$viewName) {
    $hive = switch ($root) {
        'HKCU' { [Microsoft.Win32.RegistryHive]::CurrentUser }
        'HKU' { [Microsoft.Win32.RegistryHive]::Users }
        default { [Microsoft.Win32.RegistryHive]::LocalMachine }
    }
    $view = [Microsoft.Win32.RegistryView]::$viewName
    return [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
}

function Write-HostRegistration([string]$root, [string]$viewName, [string]$subKey) {
    $base = Get-RegBaseKey $root $viewName
    try {
        $key = $base.CreateSubKey("$subKey\$HostName")
        if (-not $key) { throw 'CreateSubKey 返回空值' }
        try {
            $key.SetValue('', $manifestPath, [Microsoft.Win32.RegistryValueKind]::String)
        } finally {
            $key.Close()
        }
    } finally {
        $base.Close()
    }
}

function Read-HostRegistration([string]$root, [string]$viewName, [string]$subKey) {
    $base = Get-RegBaseKey $root $viewName
    try {
        $key = $base.OpenSubKey("$subKey\$HostName")
        if (-not $key) { return $null }
        try { return [string]$key.GetValue('') } finally { $key.Close() }
    } finally {
        $base.Close()
    }
}

function Get-InteractiveUserSid {
    # 以管理员身份运行（右键「以管理员身份运行」或 UAC 换了账号）时，
    # HKCU 指向的是「管理员账号」，而不是正在用浏览器的那个用户。
    # 这是 Windows 11 上「装完提示成功、浏览器却检测不到宿主」最常见的原因之一。
    $candidates = New-Object System.Collections.Generic.List[string]

    try {
        $user = (Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop).UserName
        if ($user) { $candidates.Add($user) }
    } catch { }

    try {
        foreach ($proc in (Get-Process -Name 'explorer' -ErrorAction SilentlyContinue)) {
            try {
                $owner = $proc.GetOwner()
                if ($owner -and $owner.User) {
                    $candidates.Add((($owner.Domain) + '\' + ($owner.User)))
                }
            } catch { }
        }
    } catch { }

    foreach ($name in $candidates) {
        try {
            $sid = (New-Object System.Security.Principal.NTAccount($name)).Translate(
                [System.Security.Principal.SecurityIdentifier]).Value
            if ($sid -and $sid -match '^S-1-5-21-') { return $sid }
        } catch { }
    }
    return ''
}

function Test-UserLevelHostsDisabled {
    $targets = @(
        @{ Sub = 'SOFTWARE\Policies\Google\Chrome'; Name = 'NativeMessagingUserLevelHosts' },
        @{ Sub = 'SOFTWARE\Policies\Microsoft\Edge'; Name = 'NativeMessagingUserLevelHosts' }
    )
    foreach ($item in $targets) {
        foreach ($viewName in $views) {
            try {
                $base = Get-RegBaseKey 'HKLM' $viewName
                try {
                    $key = $base.OpenSubKey($item.Sub)
                    if (-not $key) { continue }
                    try {
                        $value = $key.GetValue($item.Name)
                        if ($null -ne $value -and [int]$value -eq 0) { return $true }
                    } finally { $key.Close() }
                } finally { $base.Close() }
            } catch { }
        }
    }
    return $false
}

$policyBlocksUserLevel = $false
if ($SystemLevel) {
    $policyBlocksUserLevel = $true
    Write-Step '按 -SystemLevel 只注册 HKLM（需要管理员权限）'
} else {
    $policyBlocksUserLevel = Test-UserLevelHostsDisabled
    if ($policyBlocksUserLevel) {
        Write-Warn '检测到策略 NativeMessagingUserLevelHosts=0：浏览器会忽略 HKCU，只注册 HKLM'
    }
}

# 提权后要写回「发起安装的用户」，否则标准用户提权到管理员时会写错配置单元。
$useUsersHive = $false
if ($TargetSid -and $TargetSid -ne $currentSid -and $isAdmin) {
    $useUsersHive = $true
} elseif ($Elevated -and $TargetSid -and $isAdmin) {
    $useUsersHive = $true
}

# 提权但没指定用户时，自动补写「真正在用浏览器的桌面用户」的配置单元。
$interactiveSid = ''
if ($isAdmin -and -not $useUsersHive) {
    $interactiveSid = Get-InteractiveUserSid
    if ($interactiveSid -and $interactiveSid -ne $currentSid) {
        $useUsersHive = $true
        $TargetSid = $interactiveSid
        Write-Step "已提升权限，将同时写入桌面用户 ($interactiveSid) 的注册表"
    }
}
$userRoot = if ($useUsersHive) { 'HKU' } else { 'HKCU' }

$isElevatedNow = ($isAdmin -or $Elevated)
$hiveTargets = New-Object System.Collections.Generic.List[string]
if (-not $policyBlocksUserLevel) { $hiveTargets.Add($userRoot) }
if ($isElevatedNow -or $policyBlocksUserLevel) { $hiveTargets.Add('HKLM') }

$written = New-Object System.Collections.Generic.List[string]
$failedWrites = New-Object System.Collections.Generic.List[string]

foreach ($root in $hiveTargets) {
    foreach ($viewName in $views) {
        foreach ($subKey in $browserKeys) {
            try {
                Write-HostRegistration $root $viewName $subKey
                $written.Add("$root|$viewName|$subKey")
            } catch {
                $failedWrites.Add("$root/$viewName/$subKey -> $($_.Exception.Message)")
            }
        }
    }
}

# 策略要求 HKLM，但当前不是管理员：必须提权，否则装了也读不到。
if ($policyBlocksUserLevel -and -not $isElevatedNow) {
    Write-Host '  需要写入 HKLM，正在提权…' -ForegroundColor Yellow
    $elevateArgs = @('-ExtensionId', $ExtensionId, '-TargetSid', $currentSid)
    if ($InstallDir) { $elevateArgs += @('-InstallDir', "`"$InstallDir`"") }
    if ($NoCopy) { $elevateArgs += '-NoCopy' }
    $code = Restart-Elevated $elevateArgs
    exit $code
}

if ($written.Count -gt 0) {
    Write-Ok "已写入 $($written.Count) 个注册表入口（含 32/64 位视图）"
} else {
    Write-Bad '注册表写入全部失败'
}

if ($failedWrites.Count -gt 0) {
    Write-Warn "$($failedWrites.Count) 个入口写入失败"
    foreach ($item in $failedWrites) { Write-Host "      $item" -ForegroundColor DarkYellow }
}

if ($failedWrites.Count -gt 0 -and -not $isElevatedNow) {
    Write-Host '  部分入口写入失败，正在提权重试…' -ForegroundColor Yellow
    $elevateArgs = @('-ExtensionId', $ExtensionId, '-TargetSid', $currentSid)
    if ($InstallDir) { $elevateArgs += @('-InstallDir', "`"$InstallDir`"") }
    if ($NoCopy) { $elevateArgs += '-NoCopy' }
    $code = Restart-Elevated $elevateArgs
    exit $code
}

# --------------------------------------------------------------------------
# 4. 回读校验
# --------------------------------------------------------------------------
Write-Host ''
Write-Host '校验:' -ForegroundColor Cyan
if (-not (Test-Path -LiteralPath $hostPath)) {
    $problems.Add("宿主文件不存在：$hostPath")
}
try {
    $parsed = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
    if ($parsed.name -ne $HostName) { $problems.Add("清单 name 不正确：$($parsed.name)") }
    if ($parsed.path -ne $hostPath) { $problems.Add("清单 path 与安装位置不一致：$($parsed.path)") }
    if ($parsed.type -ne 'stdio') { $problems.Add("清单 type 不是 stdio：$($parsed.type)") }
    if ($parsed.allowed_origins -notcontains "chrome-extension://$ExtensionId/") {
        $problems.Add('清单 allowed_origins 缺少当前扩展 ID')
    }
} catch {
    $problems.Add("清单不是合法 JSON：$($_.Exception.Message)")
}

foreach ($entry in $written) {
    $parts = $entry.Split('|')
    try {
        $value = Read-HostRegistration $parts[0] $parts[1] $parts[2]
        if ($value -ne $manifestPath) {
            $problems.Add("$($parts[0])/$($parts[1])/$($parts[2]) 指向 '$value'，期望 $manifestPath")
        }
    } catch {
        $problems.Add("$($parts[0])/$($parts[1])/$($parts[2]) 回读失败：$($_.Exception.Message)")
    }
}
if ($written.Count -eq 0) {
    $problems.Add('没有成功写入任何注册表入口')
}

# 真正把宿主跑起来问一次 ping：这是唯一能证明「装上了而且能用」的检查。
# 只看注册表很容易得到「注册成功但连不上」的假阳性。
# 读管道是阻塞的，放进后台作业里做，超时就判定失败，避免安装脚本卡死。
if ($NoSelfCheck) {
    Write-Warn '已跳过 ping 自检（-NoSelfCheck）'
} else {
Write-Host '启动宿主自检…'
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
        $text = [Text.Encoding]::UTF8.GetString($body)
        $reply = $text | ConvertFrom-Json
        if ($reply.pong) { return 'PONG' }
        return "BAD_REPLY:$text"
    } catch {
        return "LAUNCH_ERROR:$($_.Exception.Message)"
    } finally {
        try { if (-not $proc.HasExited) { $proc.Kill() } } catch { }
        try { $proc.Dispose() } catch { }
    }
}

$probeResult = 'TIMEOUT'
$job = $null
$probeRan = $false
try {
    $job = Start-Job -ScriptBlock $probeScript -ArgumentList $hostPath
    $probeRan = $true
    if (Wait-Job -Job $job -Timeout 12) {
        $probeResult = (Receive-Job -Job $job) -join ''
    }
} catch {
    $probeResult = "JOB_ERROR:$($_.Exception.Message)"
} finally {
    if ($job) {
        try { Stop-Job -Job $job -ErrorAction SilentlyContinue } catch { }
        try { Remove-Job -Job $job -Force -ErrorAction SilentlyContinue } catch { }
    }
}

if (-not $probeRan) {
    # Start-Job 在受限环境（组策略禁用 PowerShell 作业、缺少 WMI）里会失败。
    # 那说明「自检跑不起来」，而不是「宿主坏了」——不能因此让安装失败。
    $notes.Add("未能执行 ping 自检：$probeResult")
    Write-Warn "无法执行自检（环境限制），请手动运行 diagnose-host.bat 确认：$probeResult"
} else {
    switch -Wildcard ($probeResult) {
        'PONG' { Write-Ok '宿主运行正常（ping/pong）' }
        'TIMEOUT' { $problems.Add('宿主启动后 12 秒内没有响应（可能被杀毒软件拦截，或缺少 .NET Framework 4.8）') }
        'NO_RESPONSE' { $problems.Add('宿主启动了但没有回送任何数据，通常是宿主文件损坏或被拦截') }
        'TRUNCATED' { $problems.Add('宿主返回的响应不完整') }
        'BAD_SIZE:*' { $problems.Add("宿主返回了异常的报文长度：$($probeResult.Substring(9))") }
        'LAUNCH_ERROR:*' { $problems.Add("无法启动宿主：$($probeResult.Substring(13))") }
        default { $problems.Add("宿主自检失败：$probeResult") }
    }
}
}

if ($problems.Count -eq 0) {
    Write-Ok '注册表与清单校验通过'
    if ($notes.Count -gt 0) {
        foreach ($item in $notes) { Write-Warn $item }
    }
    Write-Host ''
    Write-Host '安装完成。' -ForegroundColor Green
    Write-Host '  扩展 ID: ' -NoNewline; Write-Host $ExtensionId
    Write-Host '  宿主路径: ' -NoNewline; Write-Host $hostPath
    Write-Host '  清单路径: ' -NoNewline; Write-Host $manifestPath
    Write-Host ''
    Write-Host '下一步：'
    Write-Host '  1. 完全退出并重新打开浏览器（不是只关窗口，托盘里也要退出）。'
    Write-Host '  2. 在 chrome://extensions 里重新加载 SubVault 扩展。'
    Write-Host '  3. 打开扩展设置页 → 同步与备份，应显示「检测到本机已有密码库」或已连接。'
    exit 0
} else {
    Write-Bad "安装未完成，发现 $($problems.Count) 个问题："
    foreach ($item in $problems) { Write-Host "    - $item" -ForegroundColor Red }
    Write-Host ''
    Write-Host '排查建议：'
    Write-Host '  * 运行同目录的 diagnose-host.bat，它会把注册表、清单、策略和 ping 结果全部打印出来。'
    Write-Host '  * 确认宿主目录没有被杀毒软件隔离（%LOCALAPPDATA%\SubVaultSync\host）。'
    Write-Host '  * 确认扩展 ID 与实际安装一致（chrome://extensions 里可见）。'
    Write-Host '  * 以管理员身份重新运行: install-host.ps1 -Elevate'
    exit 1
}
