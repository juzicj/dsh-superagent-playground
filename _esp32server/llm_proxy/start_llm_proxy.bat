@echo off
chcp 65001 >nul
cd /d "%~dp0"
python qqbot_llm_proxy.py
