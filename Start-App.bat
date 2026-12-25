@echo off
chcp 65001 >nul
title Muse Account Creator - Launcher

:: Request Administrator privileges (required for OpenVPN routing)
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo Requesting Administrator rights for OpenVPN...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

:: Switch cleanly to the app folder (even after UAC elevation)
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
cd /d "%APP_DIR%"

:: Clean up any orphaned openvpn.exe or stale old server.js so latest fixes ALWAYS load!
taskkill /F /IM openvpn.exe >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*HM-Muse-Account-Creator*server.js*' -or $_.CommandLine -like '*Muse-Account-Creator*server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
timeout /t 1 /nobreak >nul

:: Find Node.js (prefer bundled portable runtime, then Program Files, then PATH)
set "NODE_EXE="
if exist "%APP_DIR%\runtime\node.exe" set "NODE_EXE=%APP_DIR%\runtime\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE (
    for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
)
if not defined NODE_EXE (
    echo [ERROR] Node.js not found! Please install Node.js 20+ from https://nodejs.org
    pause
    exit /b 1
)

:: Ensure required folders & .env exist
if not exist "%APP_DIR%\config\ovpn" mkdir "%APP_DIR%\config\ovpn"
if not exist "%APP_DIR%\data" mkdir "%APP_DIR%\data"
if not exist "%APP_DIR%\.env" (
    if exist "%APP_DIR%\.env.example" copy /y "%APP_DIR%\.env.example" "%APP_DIR%\.env" >nul
)

:: First-run dependency check
if not exist "%APP_DIR%\node_modules\playwright" (
    echo Installing required packages ^(first-time setup^)...
    call npm install
    if %errorlevel% neq 0 (
        echo [ERROR] npm install failed.
        pause
        exit /b 1
    )
)

:: Start server cleanly in the app directory (always loads latest fixes!)
echo Starting Muse Account Creator Server...
start "Muse Account Creator Server" /D "%APP_DIR%" /min "%NODE_EXE%" "%APP_DIR%\server.js"

:: Wait up to 10 seconds for the server to actually answer HTTP 200
set "TRIES=0"
:wait_loop
set /a TRIES+=1
powershell -NoProfile -Command "try { Invoke-WebRequest -Uri 'http://127.0.0.1:8787/api/status' -UseBasicParsing -TimeoutSec 1 | Out-Null; exit 0 } catch { exit 1 }"
if %errorlevel% equ 0 goto open_ui
if %TRIES% lss 10 (
    timeout /t 1 /nobreak >nul
    goto wait_loop
)
echo [WARNING] Server took longer than expected to respond on http://127.0.0.1:8787.
echo Opening browser anyway...

:open_ui
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" (
    start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --app=http://127.0.0.1:8787 --window-size=1280,840
) else if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
    start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" --app=http://127.0.0.1:8787 --window-size=1280,840
) else (
    start "" "http://127.0.0.1:8787"
)
exit /b 0
