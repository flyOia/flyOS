@echo off
rem Add the watcher to this user's Startup folder. Safe to run twice: one shortcut, overwritten.
setlocal
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\DeepSeek Task Alerts.lnk"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%LNK%');" ^
  "$s.TargetPath='%~dp0watch.cmd';$s.WorkingDirectory='%~dp0';$s.WindowStyle=7;$s.Description='DeepSeek task completion alerts';$s.Save()"
if errorlevel 1 (
  echo Failed to create the startup shortcut.
) else (
  echo Startup shortcut created: %LNK%
)
pause
