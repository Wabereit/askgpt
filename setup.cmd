@echo off
setlocal EnableExtensions

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "RC=%ERRORLEVEL%"

echo.
if not "%RC%"=="0" (
  echo [ERROR] Installation failed with exit code %RC%. See the messages above.
) else (
  echo [OK] Installation finished. Follow the steps above and README.md.
)
if not defined CHATGPT_NO_PAUSE pause
exit /b %RC%
