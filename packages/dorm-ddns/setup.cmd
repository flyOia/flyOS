@echo off
cd /d "%~dp0"
if not exist "..\..\data\plugins\dorm-ddns" mkdir "..\..\data\plugins\dorm-ddns"
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop';$id=Read-Host 'Aliyun RAM AccessKey ID for configured domain';if(!$id){exit};$s=Read-Host 'AccessKey Secret' -AsSecureString;if(!$s.Length){exit};[pscredential]::new($id,$s) | Export-Clixml '..\..\data\plugins\dorm-ddns\ram.xml'"
if not errorlevel 1 python -B update.py
pause
