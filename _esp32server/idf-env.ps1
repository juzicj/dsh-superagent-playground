# ESP-IDF 环境（这台机器的 shell 环境是残缺的，必须手动补齐才能编译）
# 用法：在 PowerShell 里先 dot-source 本文件，再跑 idf.py
#   . C:\Users\YOUR_USER\Desktop\qqbot\_esp32server\idf-env.ps1

$env:PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC;.PY'
$env:PROCESSOR_ARCHITECTURE = 'AMD64'
$env:PROCESSOR_IDENTIFIER = 'Intel64 Family 6 Model 154 Stepping 3, GenuineIntel'
$env:OS = 'Windows_NT'
$env:USERPROFILE = 'C:\Users\YOUR_USER'
$env:HOMEDRIVE = 'C:'
$env:HOMEPATH = '\Users\YOUR_USER'
$env:HOME = 'C:\Users\YOUR_USER'
$env:APPDATA = 'C:\Users\YOUR_USER\AppData\Roaming'
$env:LOCALAPPDATA = 'C:\Users\YOUR_USER\AppData\Local'
$env:TEMP = 'C:\Users\YOUR_USER\AppData\Local\Temp'
$env:TMP = $env:TEMP
$env:SYSTEMROOT = 'C:\Windows'
$env:SYSTEMDRIVE = 'C:'
$env:WINDIR = 'C:\Windows'
$env:COMSPEC = 'C:\Windows\System32\cmd.exe'
$env:PATH = 'C:\Users\YOUR_USER\AppData\Local\Programs\Python\Python311;C:\Users\YOUR_USER\AppData\Local\Programs\Python\Python311\Scripts;C:\Windows\System32;C:\Windows;C:\Windows\System32\Wbem;C:\Windows\System32\WindowsPowerShell\v1.0'

$env:IDF_TOOLS_PATH = 'D:\esp\espressif'
$env:IDF_PATH = 'D:\esp\esp-idf'

. 'D:\esp\esp-idf\export.ps1'
