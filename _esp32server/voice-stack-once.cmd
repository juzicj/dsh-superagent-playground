@echo off
rem Voice stack patrol (scheduled task entry). Runs one pass then exits.
rem Kept ASCII-only on purpose: PowerShell 5.1 reads this file as ANSI.
"C:\Program Files\dshbox\runtime\win-x64\node\node.exe" "C:\Users\YOUR_USER\Desktop\qqbot\tools\voice-keeper.mjs" --once
exit /b %ERRORLEVEL%
