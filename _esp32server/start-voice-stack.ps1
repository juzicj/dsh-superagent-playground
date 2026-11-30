param([switch]$OpenDashboard)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$asrDir = Join-Path $root 'asr_adapter'
$proxyDir = Join-Path $root 'llm_proxy'
$serverDir = Join-Path $root 'aio\xiaozhi_server-windows-amd64-v0.6.5\xiaozhi-server-windows-amd64'
$python = 'python'

function Test-Listen([int]$Port) {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

function Start-Hidden([string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory, [string]$OutLog, [string]$ErrLog) {
    $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -WorkingDirectory $WorkingDirectory `
        -WindowStyle Hidden -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog -PassThru
    Write-Output "  started PID=$($process.Id)  $FilePath"
}

Write-Output '== 大肥鱼 ESP32 语音服务 =='

if (-not (Test-Listen 10096)) {
    Write-Output 'ASR 适配层 (10096) 未运行，启动中...'
    Start-Hidden $python @('funasr_sensevoice_server.py', '--host', '127.0.0.1', '--port', '10096') `
        $asrDir (Join-Path $asrDir 'asr.out.log') (Join-Path $asrDir 'asr.err.log')
} else {
    Write-Output 'ASR 适配层 (10096) 已在运行'
}

if (-not (Test-Listen 10097)) {
    Write-Output 'qqbot 记忆代理 (10097) 未运行，启动中...'
    Start-Hidden $python @('qqbot_llm_proxy.py', '--port', '10097') `
        $proxyDir (Join-Path $proxyDir 'proxy.out.log') (Join-Path $proxyDir 'proxy.err.log')
} else {
    Write-Output 'qqbot 记忆代理 (10097) 已在运行'
}

# 克隆音色 TTS 代理（10098）：小智的 openai TTS 指向它，它再转发硅基流动 CosyVoice2。
# key 和音色 uri 在 llm_proxy/sf_tts.json 里，不从命令行传。
if (-not (Test-Listen 10098)) {
    Write-Output '克隆音色 TTS 代理 (10098) 未运行，启动中...'
    Start-Hidden $python @('sf_tts_proxy.py') `
        $proxyDir (Join-Path $proxyDir 'sf_tts.out.log') (Join-Path $proxyDir 'sf_tts.err.log')
} else {
    Write-Output '克隆音色 TTS 代理 (10098) 已在运行'
}

$ips = Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254*' -and $_.InterfaceAlias -notlike 'vEthernet*' } |
    Select-Object InterfaceAlias, IPAddress
$ip = ($ips | Where-Object { $_.IPAddress -like '192.168.137.*' } | Select-Object -First 1).IPAddress
if (-not $ip) { $ip = ($ips | Select-Object -First 1).IPAddress }

if ($ip) {
    $configPath = Join-Path $serverDir 'main_config.yaml'
    $configText = Get-Content -LiteralPath $configPath -Raw
    $expectedWs = "ws://${ip}:8989/xiaozhi/v1/"
    $expectedVision = "http://${ip}:8989/xiaozhi/api/vision"
    $needsUpdate = $configText -notmatch [regex]::Escape($expectedVision)
    if ($needsUpdate) {
        $serverWasRunning = Test-Listen 8990
        & (Join-Path $root 'update-ota-address.ps1') -Ip $ip
        if ($serverWasRunning) {
            Write-Output '注意: 配置已更新，但小智服务原本已在运行；请重启语音服务后生效。'
        }
    }
}

if (-not (Test-Listen 8990)) {
    Write-Output '小智主服务 (8081/8990/9000) 未运行，启动中...'
    Start-Hidden (Join-Path $serverDir 'xiaozhi_server.exe') @(
        '-c', 'main_config.yaml',
        '-asr-enable', '--asr-config', 'asr_server.json',
        '--manager-enable', '--manager-config', 'manager.json'
    ) $serverDir (Join-Path $serverDir 'voice.out.log') (Join-Path $serverDir 'voice.err.log')
} else {
    Write-Output '小智主服务 (8990) 已在运行'
}

# 表情注入代理：设备连 8989，代理透传给 8990，并补 llm/emotion 帧。
if (-not (Test-Listen 8989)) {
    Write-Output '表情注入代理 (8989) 未运行，启动中...'
    # 2026-11-17：8989 要接局域网里的板子，Windows 防火墙是按"程序路径"放行的。
    # 之前用 dshbox 那个 node.exe 起的，防火墙没有它的入站规则，
    # 板子连 YOUR_PC_LAN_IP:8989 直接被挡（code 0x76）。
    # nodejs 那份有 Public 入站放行，优先用它；没有再退回 dshbox。
    $nodeExe = 'C:\Program Files\nodejs\node.exe'
    if (-not (Test-Path $nodeExe)) { $nodeExe = 'C:\Program Files\dshbox\runtime\win-x64\node\node.exe' }
    if (-not (Test-Path $nodeExe)) { $nodeExe = 'node' }
    Start-Hidden $nodeExe @((Join-Path $proxyDir 'emoji_ws_proxy.mjs'), '8989', '8990') `
        $root (Join-Path $root 'logs\emoji_proxy.log') (Join-Path $root 'logs\emoji_proxy.err')
} else {
    Write-Output '表情注入代理 (8989) 已在运行'
}

Start-Sleep -Seconds 4
Write-Output ''
Write-Output "管理后台: http://127.0.0.1:8081/"
$ips | ForEach-Object { Write-Output "网卡 $($_.InterfaceAlias): $($_.IPAddress)" }
if ($ip) {
    Write-Output "OTA 地址: http://${ip}:8989/xiaozhi/ota/"
    Write-Output "设备 WebSocket: ws://${ip}:8989/xiaozhi/v1/"
}
Write-Output '注意: ESP32-S3 只支持 2.4GHz WiFi；请确保它和电脑连接同一个 2.4GHz 局域网。'

if ($OpenDashboard) {
    Start-Process 'http://127.0.0.1:8081/'
}
