$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ports = 8081, 8989, 8990, 9000, 10096, 10097, 10098
$pids = Get-NetTCPConnection -State Listen -LocalPort $ports -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique

if (-not $pids) {
    Write-Output '没有发现正在运行的大肥鱼语音服务。'
    exit 0
}

foreach ($processId in $pids) {
    $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if (-not $process) { continue }
    $commandLine = (Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -ErrorAction SilentlyContinue).CommandLine
    $isOurs = ($commandLine -match [regex]::Escape($root)) -or ($commandLine -match 'funasr_sensevoice_server\.py|qqbot_llm_proxy\.py|sf_tts_proxy\.py|emoji_ws_proxy\.mjs')
    if ($commandLine -and -not $isOurs) {
        Write-Output "跳过非本目录服务 PID=$processId $($process.ProcessName): $commandLine"
        continue
    }
    Write-Output "停止 $($process.ProcessName) PID=$processId"
    Stop-Process -Id $processId -Force
}
