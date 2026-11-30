# 大肥鱼守护（简化 PowerShell 版）：桥 / NapCat 掉了自动拉起
# 更完整的守护是 tools\keep-alive.mjs（含邮件报警与自愈）。
$ErrorActionPreference = 'SilentlyContinue'

$root   = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$napcat = 'D:\napcat-onekey\NapCat.52230.Shell'   # 按本机 NapCat 安装路径修改
$logDir = Join-Path $root 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
$log    = Join-Path $logDir 'keepalive.log'
$node   = Join-Path $env:ProgramFiles 'nodejs\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }

Add-Content -Path $log -Value ('[' + (Get-Date -Format 'MM-dd HH:mm:ss') + '] 守护启动') -Encoding UTF8

$lastBeat = ''

while ($true) {

    $bridgeUp = Get-NetTCPConnection -State Listen -LocalPort 15500 -ErrorAction SilentlyContinue
    if (-not $bridgeUp) {
        Add-Content -Path $log -Value ('[' + (Get-Date -Format 'HH:mm:ss') + '] 桥没在听，拉起') -Encoding UTF8
        Start-Process -FilePath $node -ArgumentList (Join-Path $root 'bridge.mjs') -WorkingDirectory $root -WindowStyle Hidden
        Start-Sleep -Seconds 8
    }

    $qq = Get-Process -Name QQ -ErrorAction SilentlyContinue
    if (-not $qq) {
        Add-Content -Path $log -Value ('[' + (Get-Date -Format 'HH:mm:ss') + '] QQ 没了，拉起 NapCat') -Encoding UTF8
        Start-Process -FilePath (Join-Path $napcat 'NapCatWinBootMain.exe') -WorkingDirectory $napcat
        Start-Sleep -Seconds 15
    }

    $now = Get-Date -Format 'yyyy-MM-dd HH'
    if ($now -ne $lastBeat) {
        $lastBeat = $now
        $b = '掉'
        if (Get-NetTCPConnection -State Listen -LocalPort 15500 -ErrorAction SilentlyContinue) { $b = '在' }
        $o = '掉'
        if (Get-NetTCPConnection -State Listen -LocalPort 3000 -ErrorAction SilentlyContinue) { $o = '在' }
        $free = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1)
        Add-Content -Path $log -Value ('[' + (Get-Date -Format 'MM-dd HH:mm:ss') + '] 心跳 桥=' + $b + ' OneBot=' + $o + ' 内存=' + $free + 'GB') -Encoding UTF8
    }

    Start-Sleep -Seconds 30
}
