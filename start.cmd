@echo off
REM ---------------------------------------------------------------------------
REM SupplyChainPulse - start the whole application.
REM
REM Double-click this file, or run it from a terminal. It brings up the database,
REM applies migrations, starts the web app and the workers, waits until the app
REM answers, and opens it. Nothing to install and no npm commands to remember.
REM
REM Stop it again with stop.cmd.
REM ---------------------------------------------------------------------------
setlocal
cd /d "%~dp0"

echo.
echo  SupplyChainPulse
echo  ----------------
echo.

docker version >nul 2>&1
if errorlevel 1 (
  echo  Docker is not running.
  echo.
  echo  Start Docker Desktop, wait for the whale icon to settle, then run this again.
  echo.
  pause
  exit /b 1
)

if not exist ".env" (
  echo  No .env found - creating one from .env.example.
  copy /y ".env.example" ".env" >nul
  echo.
  echo  The app will start, but outreach stays blocked until you fill in the
  echo  sender identity in .env. Everything else works.
  echo.
)

echo  Building and starting ^(first run takes a few minutes^)...
echo.
docker compose --profile app up -d --build
if errorlevel 1 (
  echo.
  echo  Startup failed. The output above says why.
  echo.
  pause
  exit /b 1
)

echo.
echo  Waiting for the app to answer...
set /a attempts=0
:wait
set /a attempts+=1
curl -sf -o nul http://localhost:3000/api/health 2>nul
if not errorlevel 1 goto ready
if %attempts% geq 60 (
  echo.
  echo  The app did not become healthy in time. Check the logs with:
  echo      docker compose --profile app logs web
  echo.
  pause
  exit /b 1
)
timeout /t 2 /nobreak >nul
goto wait

:ready
echo.
echo  Ready.
echo.
echo    Operations ^(plain^)      http://localhost:3000/operations?view=plain
echo    Operations ^(business^)   http://localhost:3000/operations?view=business
echo    Operations ^(technical^)  http://localhost:3000/operations?view=technical
echo    Command dashboard       http://localhost:3000/command
echo    Sign in                 http://localhost:3000/login
echo.
start "" "http://localhost:3000/operations?view=plain"
endlocal
