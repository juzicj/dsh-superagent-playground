# 用系统自带 TTS 把文字念成 wav
# 参数：-Text 要念的字  -Out 输出 wav 路径  -Voice 音色名  -Rate 语速(-10~10)
param(
    [Parameter(Mandatory = $true)][string]$Text,
    [Parameter(Mandatory = $true)][string]$Out,
    [string]$Voice = 'Microsoft Huihui Desktop',
    [int]$Rate = 0
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech

$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try { $synth.SelectVoice($Voice) } catch { }
$synth.Rate = $Rate
$synth.Volume = 100

$dir = Split-Path -Parent $Out
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

$synth.SetOutputToWaveFile($Out)
$synth.Speak($Text)
$synth.Dispose()

Write-Output "OK $Out"
