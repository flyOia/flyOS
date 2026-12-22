@echo off
cd /d "%~dp0"
powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$p=(Get-Process FlClash -ErrorAction SilentlyContinue | Select-Object -First 1).Path; if(!$p){$p='C:\Program Files\FlClash\FlClash.exe'}; if(Test-Path -LiteralPath $p){Start-Process -FilePath $p -WorkingDirectory (Split-Path $p)}"
