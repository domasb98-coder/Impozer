@echo off
setlocal enabledelayedexpansion

set "SCRIPT_DIR=%~dp0"
set "ROOT_DIR=%SCRIPT_DIR%.."
set "EXT_DIR=%APPDATA%\Adobe\CEP\extensions\ImpozerPro"

echo ========================================================
echo  Impozer Pro - Adobe Illustrator CEP 12 Installer
echo ========================================================
echo.

if not exist "%ROOT_DIR%\index.html" (
  echo [ERROR] Could not find index.html at "%ROOT_DIR%\index.html"
  pause
  exit /b 1
)

echo [1/3] Syncing latest index.html into cep-plugin\...
copy /Y "%ROOT_DIR%\index.html" "%SCRIPT_DIR%index.html" >nul
if errorlevel 1 (
  echo [ERROR] Failed to copy index.html
  pause
  exit /b 1
)

echo [2/3] Installing extension to "%EXT_DIR%"...
if not exist "%EXT_DIR%" mkdir "%EXT_DIR%"
if not exist "%EXT_DIR%\CSXS" mkdir "%EXT_DIR%\CSXS"
if not exist "%EXT_DIR%\host" mkdir "%EXT_DIR%\host"

copy /Y "%SCRIPT_DIR%index.html" "%EXT_DIR%\index.html" >nul
copy /Y "%SCRIPT_DIR%.debug" "%EXT_DIR%\.debug" >nul
copy /Y "%SCRIPT_DIR%CSXS\manifest.xml" "%EXT_DIR%\CSXS\manifest.xml" >nul
copy /Y "%SCRIPT_DIR%host\index.jsx" "%EXT_DIR%\host\index.jsx" >nul

if exist "%ROOT_DIR%\js" (
  xcopy /E /I /Y "%ROOT_DIR%\js" "%EXT_DIR%\js" >nul
)
if exist "%ROOT_DIR%\public" (
  xcopy /E /I /Y "%ROOT_DIR%\public" "%EXT_DIR%\public" >nul
)

echo [3/3] Done!
echo.
echo Installed to: %EXT_DIR%
echo.
echo IMPORTANT (first-time setup):
echo   1. Double-click "enable-cep-debug.reg" in this folder to enable unsigned CEP extensions (CSXS.11 / CSXS.12).
echo   2. Restart Adobe Illustrator 2025.
echo   3. Open: Window -^> Extensions -^> Impozer Pro
echo   4. Remote DevTools (optional): http://localhost:8088
echo.
pause
