@echo off
rem FUTURE XY Download Engine - Windows installer
rem Registers this folder's native messaging host for Chrome and Edge.
rem Run from a normal PowerShell/cmd window; no administrator rights are needed.

setlocal
set "HOST_NAME=com.futurexy.downloader"
set "SCRIPT_DIR=%~dp0"
set "NODE_EXE=%~1"

if "%NODE_EXE%"=="" (
  for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
)

if not exist "%NODE_EXE%" (
  echo [1/4] Node.js was not found.
  echo        Install Node.js 18 or newer from https://nodejs.org/ and run this file again,
  echo        or pass the full path to node.exe as the first argument.
  exit /b 1
)

for %%I in ("%SCRIPT_DIR%..") do set "PROJECT_DIR=%%~fI"
set "EXTENSION_ID="
set "ID_FILE=%TEMP%\fxy-extension-id.txt"
"%NODE_EXE%" "%SCRIPT_DIR%extension-id.mjs" "%PROJECT_DIR%" > "%ID_FILE%" 2>nul
if exist "%ID_FILE%" (
  set /p EXTENSION_ID=<"%ID_FILE%"
  del "%ID_FILE%" >nul 2>&1
)

if "%EXTENSION_ID%"=="" (
  echo [1/4] Could not work out this extension's id.
  echo        Pass it as the second argument, e.g.:
  echo          install-windows.cmd "C:\Program Files\nodejs\node.exe" abcdefghijklmnopabcdefghijklmnop
  exit /b 1
)

if not "%~2"=="" set "EXTENSION_ID=%~2"

echo [1/4] Using Node: %NODE_EXE%
echo        Extension id: %EXTENSION_ID%

rem Chrome and Edge require forward slashes in the "path" field on Windows.
set "NODE_JSON=%NODE_EXE:\=/%"

rem The host manifest has no "args" field: Chrome launches "path" directly. A launcher
rem keeps Node as the engine runtime without needing a compiled host.
set "LAUNCHER=%SCRIPT_DIR%fxy-engine-host.bat"
> "%LAUNCHER%" echo @echo off
>> "%LAUNCHER%" echo "%NODE_EXE%" "%%~dp0fxy-engine.mjs" %%*

set "LAUNCHER_JSON=%LAUNCHER:\=/%"
set "MANIFEST=%SCRIPT_DIR%%HOST_NAME%.json"

> "%MANIFEST%" echo {
>> "%MANIFEST%" echo   "name": "%HOST_NAME%",
>> "%MANIFEST%" echo   "description": "FUTURE XY local download engine",
>> "%MANIFEST%" echo   "path": "%LAUNCHER_JSON%",
>> "%MANIFEST%" echo   "type": "stdio",
>> "%MANIFEST%" echo   "allowed_origins": ["chrome-extension://%EXTENSION_ID%/"]
>> "%MANIFEST%" echo }

echo [2/4] Wrote %MANIFEST%

reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\%HOST_NAME%" /ve /t REG_SZ /d "%MANIFEST%" /f >nul
if errorlevel 1 (
  echo [3/4] Could not register the Chrome native messaging host.
  exit /b 1
)
echo [3/4] Registered for Google Chrome

reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\%HOST_NAME%" /ve /t REG_SZ /d "%MANIFEST%" /f >nul
if errorlevel 1 (
  echo [4/4] Could not register the Microsoft Edge native messaging host.
  exit /b 1
)
echo [4/4] Registered for Microsoft Edge

echo.
echo Done. Reload the FUTURE XY extension on chrome://extensions, then press
echo "Check engine" in the Video Downloader.
echo.
echo Optional: install yt-dlp to enable platform-page downloads:
echo   winget install yt-dlp.yt-dlp
echo   winget install Gyan.FFmpeg
echo.
echo The engine saves to %%USERPROFILE%%\Downloads\FUTURE XY by default.
echo You can change the folder from the Video Downloader.
endlocal
