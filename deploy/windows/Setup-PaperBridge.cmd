@echo off
if "%~1"=="" goto wizard
powershell.exe -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0Connect-Windows.ps1" -Guided -SessionFile "%~f1"
goto done
:wizard
powershell.exe -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0Connect-Windows.ps1" -Guided
:done
set "result=%ERRORLEVEL%"
pause
exit /b %result%
