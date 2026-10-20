@echo off
REM ---------------------------------------------------------------------------
REM SupplyChainPulse - stop the application.
REM
REM Stops the web app, the workers and the database. Your data is kept: it lives
REM in a Docker volume, so starting again picks up exactly where you left off.
REM
REM To erase the data as well, run:  docker compose --profile app down -v
REM ---------------------------------------------------------------------------
setlocal
cd /d "%~dp0"

echo.
echo  Stopping SupplyChainPulse...
docker compose --profile app down

echo.
echo  Stopped. Your data is kept; start.cmd brings it all back.
echo.
endlocal
