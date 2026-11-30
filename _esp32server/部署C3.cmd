@echo off
chcp 936 >nul
"C:\Users\YOUR_USER\AppData\Local\Programs\Python\Python311\python.exe" "%~dp0deploy_c3.py" %*
pause
