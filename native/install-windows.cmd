@echo off
rem FUTURE XY Download Engine - Windows installer
rem Registers the native messaging host com.futurexy.downloader for Chrome and Edge.
rem Current user only. No administrator rights are needed.
rem
rem Usage:
rem   install-windows.cmd [install] [--extension-id <id>] [--node <path-to-node.exe>]
rem   install-windows.cmd uninstall [--remove-data]
rem
rem Optional local settings: copy install-settings.cmd.example to install-settings.cmd
rem and set FXY_EXTENSION_ID (Chrome Web Store id or unpacked id) and FXY_NODE_EXE.

setlocal EnableExtensions DisableDelayedExpansion

set "HOST_NAME=com.futurexy.downloader"
set "SCRIPT_DIR=%~dp0"
set "ACTION=install"
set "EXTENSION_ID="
set "NODE_EXE="
set "REMOVE_DATA=0"

if exist "%SCRIPT_DIR%install-settings.cmd" (
  call "%SCRIPT_DIR%install-settings.cmd"
)
if not defined EXTENSION_ID if defined FXY_EXTENSION_ID set "EXTENSION_ID=%FXY_EXTENSION_ID%"
if not defined NODE_EXE if defined FXY_NODE_EXE set "NODE_EXE=%FXY_NODE_EXE%"

:parse_args
if "%~1"=="" goto args_done
if /i "%~1"=="install" (
  set "ACTION=install"
  shift
  goto parse_args
)
if /i "%~1"=="uninstall" (
  set "ACTION=uninstall"
  shift
  goto parse_args
)
if /i "%~1"=="--extension-id" (
  if "%~2"=="" goto missing_extension_id
  set "EXTENSION_ID=%~2"
  shift
  shift
  goto parse_args
)
if /i "%~1"=="--node" (
  if "%~2"=="" goto missing_node
  set "NODE_EXE=%~2"
  shift
  shift
  goto parse_args
)
if /i "%~1"=="--remove-data" (
  set "REMOVE_DATA=1"
  shift
  goto parse_args
)
if /i "%~1"=="--help" goto usage
if /i "%~1"=="-h" goto usage
if /i "%~1"=="/?" goto usage

rem Legacy positional arguments: node.exe path first, extension id second.
if exist "%~1" (
  if not defined NODE_EXE (
    set "NODE_EXE=%~1"
    shift
    goto parse_args
  )
)
rem A positional argument that starts with a dash is an unknown flag.
if "%~1:~0,1%"=="-" goto unknown_arg
if not defined EXTENSION_ID (
  set "EXTENSION_ID=%~1"
  shift
  goto parse_args
)

:unknown_arg
echo [error] Unknown argument: %~1
echo         Run "native\install-windows.cmd --help" for the options.
exit /b 1

:missing_extension_id
echo [error] --extension-id needs a value, for example:
echo           install-windows.cmd --extension-id abcdefghijklmnopabcdefghijklmnop
exit /b 1

:missing_node
echo [error] --node needs a value, for example:
echo           install-windows.cmd --node "C:\Program Files\nodejs\node.exe"
exit /b 1

:usage
echo.
echo FUTURE XY Download Engine - Windows installer
echo.
echo   install-windows.cmd [install] [--extension-id ^<id^>] [--node ^<path^>]
echo       Write the host manifest and launcher, then register them for Chrome and Edge.
echo.
echo   install-windows.cmd uninstall [--remove-data]
echo       Remove the registry entries, host manifest and launcher.
echo       --remove-data also deletes the engine jobs, log and config in
echo       %%APPDATA%%\FUTURE XY Download Engine. Downloaded video files are never deleted.
echo.
echo   --extension-id ^<id^>   Extension id for allowed_origins. Use the Chrome Web Store
echo                          id for a store install, or the unpacked id from
echo                          chrome://extensions. If omitted, the installer uses
echo                          FXY_EXTENSION_ID from install-settings.cmd, then tries
echo                          to compute the unpacked id of the project this folder is in.
echo   --node ^<path^>         Full path to node.exe. If omitted, the installer uses
echo                          FXY_NODE_EXE from install-settings.cmd, then PATH.
echo.
exit /b 0

:args_done
if /i "%ACTION%"=="uninstall" goto do_uninstall

rem ------------------------------------------------------------------- install ----
if not defined NODE_EXE (
  for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
)
if not defined NODE_EXE (
  echo [error] Node.js was not found on PATH.
  echo         Install Node.js 18 or newer from https://nodejs.org/ and run this file again.
  echo         Or pass the full path: install-windows.cmd --node "C:\Program Files\nodejs\node.exe"
  exit /b 1
)
if not exist "%NODE_EXE%" (
  echo [error] Node.js was not found at: %NODE_EXE%
  echo         Check the path and run the installer again.
  exit /b 1
)

rem Compute the unpacked extension id when this native folder is inside the project.
if not defined EXTENSION_ID (
  if exist "%SCRIPT_DIR%extension-id.mjs" (
    if exist "%SCRIPT_DIR%..\manifest.json" (
      for %%I in ("%SCRIPT_DIR%..") do set "PROJECT_DIR=%%~fI"
      set "ID_FILE=%TEMP%\fxy-extension-id-%RANDOM%-%RANDOM%.txt"
      "%NODE_EXE%" "%SCRIPT_DIR%extension-id.mjs" "%PROJECT_DIR%" > "%ID_FILE%" 2>nul
      if exist "%ID_FILE%" (
        set /p EXTENSION_ID=<"%ID_FILE%"
        del /q "%ID_FILE%" >nul 2>&1
      )
    )
  )
)

if not defined EXTENSION_ID (
  echo [error] No extension id was given, and the unpacked id could not be computed.
  echo.
  echo         Use the Chrome Web Store id for a store install. Open the extension in
  echo         chrome://extensions and copy its ID, or copy the 32-letter id from the
  echo         Web Store URL.
  echo         Then run one of these:
  echo           install-windows.cmd --extension-id ^<id^>
  echo           copy install-settings.cmd.example install-settings.cmd
  echo           ^(edit FXY_EXTENSION_ID in install-settings.cmd, then run install-windows.cmd^)
  echo.
  echo         The installer never guesses or invents a Web Store id.
  exit /b 1
)

echo [1/5] Node.js: %NODE_EXE%
echo       Extension id: %EXTENSION_ID%

set "FXY_HOST_DIR=%SCRIPT_DIR%"
set "FXY_NODE_EXE=%NODE_EXE%"
set "FXY_EXTENSION_ID=%EXTENSION_ID%"
"%NODE_EXE%" "%SCRIPT_DIR%host-setup.mjs" install
set "SETUP_RC=%ERRORLEVEL%"
if not "%SETUP_RC%"=="0" (
  echo [error] Native host setup failed ^(code %SETUP_RC%^).
  echo         Read the message above, fix the problem, and run the installer again.
  exit /b 1
)
echo [2/5] Wrote the native host manifest and launcher in:
echo       %SCRIPT_DIR%

set "HOST_MANIFEST=%SCRIPT_DIR%%HOST_NAME%.json"
reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\%HOST_NAME%" /ve /t REG_SZ /d "%HOST_MANIFEST%" /f >nul
if errorlevel 1 (
  echo [error] Could not register the Chrome native messaging host in HKCU.
  echo         Check that you can write to HKCU\Software\Google\Chrome, then run the installer again.
  exit /b 1
)
echo [3/5] Registered for Google Chrome

reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\%HOST_NAME%" /ve /t REG_SZ /d "%HOST_MANIFEST%" /f >nul
if errorlevel 1 (
  echo [error] Could not register the Microsoft Edge native messaging host in HKCU.
  echo         Check that you can write to HKCU\Software\Microsoft\Edge, then run the installer again.
  exit /b 1
)
echo [4/5] Registered for Microsoft Edge

echo [5/5] Checking optional tools...
where yt-dlp >nul 2>&1
if errorlevel 1 (
  echo       yt-dlp: not found. Platform pages such as YouTube need it.
  echo         Install it with: winget install yt-dlp.yt-dlp
) else (
  echo       yt-dlp: found
)
where ffmpeg >nul 2>&1
if errorlevel 1 (
  echo       ffmpeg: not found. Merged video + audio formats need it.
  echo         Install it with: winget install Gyan.FFmpeg
) else (
  echo       ffmpeg: found
)
echo       Direct http(s) media files work without yt-dlp and ffmpeg.

echo.
echo Done.
echo 1. Restart Chrome or Edge. Reload the FUTURE XY extension on chrome://extensions.
echo 2. Open the Video Downloader and press "Check engine".
echo    The status line should read "Local engine ready".
echo.
echo The engine saves to %%USERPROFILE%%\Downloads\FUTURE XY Downloads by default.
echo You can change the folder from the Video Downloader.
echo.
echo To remove the host later, run:
echo   "%SCRIPT_DIR%uninstall-windows.cmd"
echo.
set "SETUP_RC="
exit /b 0

rem ----------------------------------------------------------------- uninstall ----
:do_uninstall
reg delete "HKCU\Software\Google\Chrome\NativeMessagingHosts\%HOST_NAME%" /f >nul 2>&1
if not errorlevel 1 echo Removed the Google Chrome host registration.
reg delete "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\%HOST_NAME%" /f >nul 2>&1
if not errorlevel 1 echo Removed the Microsoft Edge host registration.

set "FXY_HOST_DIR=%SCRIPT_DIR%"
if defined NODE_EXE (
  if exist "%NODE_EXE%" (
    "%NODE_EXE%" "%SCRIPT_DIR%host-setup.mjs" uninstall
    goto uninstall_files_done
  )
)
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if defined NODE_EXE if exist "%NODE_EXE%" (
  "%NODE_EXE%" "%SCRIPT_DIR%host-setup.mjs" uninstall
  goto uninstall_files_done
)
rem Node.js is not available: remove only the two files this installer creates.
if exist "%SCRIPT_DIR%fxy-engine-host.bat" (
  del /q "%SCRIPT_DIR%fxy-engine-host.bat"
  echo Removed %SCRIPT_DIR%fxy-engine-host.bat
)
if exist "%SCRIPT_DIR%%HOST_NAME%.json" (
  del /q "%SCRIPT_DIR%%HOST_NAME%.json"
  echo Removed %SCRIPT_DIR%%HOST_NAME%.json
)

:uninstall_files_done
if "%REMOVE_DATA%"=="1" (
  if exist "%APPDATA%\FUTURE XY Download Engine" (
    rmdir /s /q "%APPDATA%\FUTURE XY Download Engine"
    echo Removed engine data: %%APPDATA%%\FUTURE XY Download Engine
  ) else (
    echo Engine data folder was already absent.
  )
) else (
  echo Engine data is kept in %%APPDATA%%\FUTURE XY Download Engine.
  echo To delete it too, run: uninstall-windows.cmd --remove-data
)
echo.
echo Uninstall finished. The engine program files in this folder were not deleted.
echo To remove them, delete this folder after you close running downloads.
echo Reload the extension or restart the browser.
exit /b 0
