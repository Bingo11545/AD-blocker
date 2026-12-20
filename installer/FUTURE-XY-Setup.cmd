@echo off
rem FUTURE XY Download Engine - Windows setup launcher.
rem Starts FUTURE-XY-Setup.ps1 with the built-in Windows PowerShell.
rem Usage:
rem   FUTURE-XY-Setup.cmd
rem   FUTURE-XY-Setup.cmd -ExtensionId <chrome-web-store-or-unpacked-id>
rem   FUTURE-XY-Setup.cmd -Action uninstall [-RemoveData]
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0FUTURE-XY-Setup.ps1" %*
exit /b %ERRORLEVEL%
