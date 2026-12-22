@echo off
rem Stop the watcher via its own --stop switch (reads pid from the state file).
cd /d "%~dp0"
python -X utf8 "%~dp0watch.py" --stop
exit /b 0
