@echo off
rem Start the DeepSeek task-completion watcher (no window, single instance).
cd /d "%~dp0"
set "PY=pythonw"
where pythonw >nul 2>nul || set "PY=python"
start "" "%PY%" -X utf8 "%~dp0watch.py" >nul 2>nul
exit /b 0
