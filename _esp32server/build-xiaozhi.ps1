# 编译小智固件 v2.2.4（bread-compact-wifi / ESP32-S3）
# 依赖：D:\esp\esp-idf-5.5 （IDF 5.5.2）+ D:\esp\xiaozhi-esp32
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File build-xiaozhi.ps1

$src = 'D:\esp\xiaozhi-esp32'

. 'C:\Users\YOUR_USER\Desktop\qqbot\_esp32server\idf-env55.ps1'

Set-Location $src

Write-Output "=== IDF 版本 ==="
& idf.py --version

Write-Output "=== set-target esp32s3 ==="
& idf.py set-target esp32s3
Write-Output ("set-target EXIT=" + $LASTEXITCODE)

Write-Output "=== build ==="
& idf.py build
Write-Output ("build EXIT=" + $LASTEXITCODE)
