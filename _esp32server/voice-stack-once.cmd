@echo off
rem Voice stack patrol (scheduled task entry). Runs one pass then exits.
rem Kept ASCII-only on purpose: PowerShell 5.1 reads this file as ANSI.
rem Prefer official nodejs if present (firewall inbound rule); else PATH node.
setlocal
set "ROOT=%~dp0.."
set "KEEPER=%ROOT%\tools\voice-keeper.mjs"
set "NODE=node"
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
"%NODE%" "%KEEPER%" --once
exit /b %ERRORLEVEL%
