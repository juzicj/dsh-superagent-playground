@echo off
chcp 65001 >nul
title 大肥鱼守护
set ROOT=%~dp0..
cd /d "%ROOT%"
where node >nul 2>nul
if %ERRORLEVEL%==0 (
  start "" /MIN node "%ROOT%\tools\keep-alive.mjs"
  echo 守护已启动（后台隐藏运行），日志在 logs\keepalive.log
) else (
  echo 未找到 node，请先安装 Node.js 或把 node 加入 PATH
)
timeout /t 3 >nul
