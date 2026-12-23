@echo off
setlocal EnableExtensions

set "BRIDGE_DIR=%~dp0"
set "PY_CMD="

where py >nul 2>nul
if not errorlevel 1 (
  py -3 -c "import sys; raise SystemExit(0 if sys.version_info[0] >= 3 else 1)" >nul 2>nul
  if not errorlevel 1 set "PY_CMD=py -3"
)

if not defined PY_CMD (
  where python >nul 2>nul
  if not errorlevel 1 (
    python -c "import sys; raise SystemExit(0 if sys.version_info[0] >= 3 else 1)" >nul 2>nul
    if not errorlevel 1 set "PY_CMD=python"
  )
)

if not defined PY_CMD (
  where python3 >nul 2>nul
  if not errorlevel 1 (
    python3 -c "import sys; raise SystemExit(0 if sys.version_info[0] >= 3 else 1)" >nul 2>nul
    if not errorlevel 1 set "PY_CMD=python3"
  )
)

if not defined PY_CMD (
  echo [ERROR] Python 3 was not found.
  echo.
  echo Install Python 3 from https://www.python.org/downloads/ and tick
  echo "Add python.exe to PATH", then reopen a terminal and run this file again.
  echo See README.md for details.
  if not defined CHATGPT_NO_PAUSE pause
  exit /b 1
)

echo Starting AskGPT relay with: %PY_CMD%
echo Relay config: "%BRIDGE_DIR%config.json"
echo.

%PY_CMD% "%BRIDGE_DIR%relay.py" %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [ERROR] relay exited with code %EXIT_CODE%.
  echo Common causes: port 8765 is already in use, or config.json has invalid JSON.
  echo See README.md for troubleshooting.
  if not defined CHATGPT_NO_PAUSE pause
)

exit /b %EXIT_CODE%
