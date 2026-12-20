@echo off
rem FUTURE XY Download Engine - Windows uninstall wrapper.
rem Same as: install-windows.cmd uninstall [--remove-data]
call "%~dp0install-windows.cmd" uninstall %*
exit /b %ERRORLEVEL%
