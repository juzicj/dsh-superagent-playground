# start-all.ps1 —— 转发到 tools\keep-alive.mjs
# 真正的启动逻辑在 tools\keep-alive.mjs：拉 NapCat、拉桥、掉了重来。
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
Start-Process -FilePath $node -ArgumentList (Join-Path $root 'tools\keep-alive.mjs') `
  -WorkingDirectory $root -WindowStyle Hidden
