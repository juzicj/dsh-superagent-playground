param(
    [Parameter(Mandatory = $true)]
    [string]$Ip
)

$ErrorActionPreference = 'Stop'
$parsed = $null
if (-not [System.Net.IPAddress]::TryParse($Ip, [ref]$parsed)) {
    throw "不是有效 IPv4 地址: $Ip"
}

$config = Join-Path $PSScriptRoot 'aio\xiaozhi_server-windows-amd64-v0.6.5\xiaozhi-server-windows-amd64\main_config.yaml'

# 2026-11-10 修：原来用 Get-Content -Raw / Set-Content 的默认编码读写。
# main_config.yaml 是「UTF-8 无 BOM」，PowerShell 5.1 会按 GBK 解码：
# 中文注释变乱码，而且 GBK 双字节把行尾换行字节吃掉 → 整份 YAML 结构被拆散，
# 小智服务端起不来（2026-11-10 19:56 就这么挂的）。必须显式 UTF-8 读、UTF-8 无 BOM 写，并留 .bak。
$text = [System.IO.File]::ReadAllText($config, [System.Text.Encoding]::UTF8)
$newText = $text -replace 'ws://\d{1,3}(?:\.\d{1,3}){3}:8989/xiaozhi/v1/', "ws://${Ip}:8989/xiaozhi/v1/"
$newText = $newText -replace 'http://\d{1,3}(?:\.\d{1,3}){3}:8989/xiaozhi/api/vision', "http://${Ip}:8989/xiaozhi/api/vision"
if ($newText -eq $text) {
    Write-Output 'OTA 和视觉地址已经是最新，无需修改。'
} else {
    Copy-Item -LiteralPath $config -Destination ($config + '.bak') -Force -ErrorAction SilentlyContinue
    [System.IO.File]::WriteAllText($config, $newText, [System.Text.UTF8Encoding]::new($false))
    Write-Output "已更新 OTA/视觉地址: ws://${Ip}:8989/xiaozhi/v1/ | http://${Ip}:8989/xiaozhi/api/vision"
}

Write-Output '设备配网页请填:'
Write-Output "http://${Ip}:8989/xiaozhi/ota/"
Write-Output '修改后重启小智主服务生效。'
