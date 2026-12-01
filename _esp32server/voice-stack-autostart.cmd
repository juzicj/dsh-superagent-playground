@echo off
rem 语音栈巡检（计划任务入口）：跑一次 voice-keeper.mjs --once，退出码就是真实结果
rem 2026-11-15 改：以前套 start + powershell，任务永远返回 0，服务没了也报"成功"
setlocal
set "ROOT=%~dp0.."
set "KEEPER=%ROOT%\tools\voice-keeper.mjs"
set "NODE=node"
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
"%NODE%" "%KEEPER%" --once
exit /b %ERRORLEVEL%
