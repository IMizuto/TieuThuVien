@echo off
setlocal
cd /d "%~dp0"

set "TTV_URL=http://127.0.0.1:8787/"
set "TTV_HEALTH=http://127.0.0.1:8787/api/health"

REM Check if local server is already running
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri '%TTV_HEALTH%' -TimeoutSec 2 -UseBasicParsing; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; exit 1" >nul 2>&1
if %errorlevel%==0 (
  echo [TTV] Server da chay san tai %TTV_URL%
  goto :open_browser
)

REM Find Python executable
set "PY_EXE="
if exist "D:\Python\python.EXE" set "PY_EXE=D:\Python\python.EXE"
if not defined PY_EXE (
  where python >nul 2>&1
  if %errorlevel%==0 set "PY_EXE=python"
)
if not defined PY_EXE (
  where py >nul 2>&1
  if %errorlevel%==0 set "PY_EXE=py"
)
if not defined PY_EXE (
  echo [TTV] Khong tim thay Python. Vui long cai Python 3.10+ hoac dat D:\Python\python.EXE.
  pause
  exit /b 1
)

echo [TTV] Dang khoi dong may chu Tieu Thu Vien tai %TTV_URL% ...
if /I "%PY_EXE%"=="py" (
  start "Tieu Thu Vien Server" /min cmd /c "py -3 ""%~dp0server.py"""
) else (
  start "Tieu Thu Vien Server" /min "%PY_EXE%" "%~dp0server.py"
)

REM Wait up to 10 seconds for /api/health to respond
powershell -NoProfile -Command "for ($i = 0; $i -lt 20; $i++) { try { $r = Invoke-WebRequest -Uri '%TTV_HEALTH%' -TimeoutSec 1 -UseBasicParsing; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; Start-Sleep -Milliseconds 500 }; exit 1" >nul 2>&1
if not %errorlevel%==0 (
  echo [TTV] Khong ket noi duoc toi %TTV_HEALTH%. Hay kiem tra cua so "Tieu Thu Vien Server".
  pause
  exit /b 1
)

:open_browser
echo [TTV] Mo trinh duyet: %TTV_URL%
start "" "%TTV_URL%"
exit /b 0
