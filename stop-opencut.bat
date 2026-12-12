@echo off
title OpenCut AI Stopper
cd /d "%~dp0"

echo ==========================================
echo           OpenCut AI Shutdown Script
echo ==========================================
echo.

echo [1/2] Stopping Docker services...
:: Run docker compose down (including both GPU and standard configs to cover all bases)
docker compose -f docker-compose.yml -f docker-compose.gpu.yml down 2>nul
if %errorlevel% neq 0 (
    docker compose down 2>nul
)
echo Docker services stopped.
echo.

echo [2/2] Stopping Web Frontend dev server...
:: Terminate the CMD window and all child processes (bun/node) cleanly using window title
taskkill /T /F /FI "WINDOWTITLE eq OpenCut-AI Dev Server*" >nul 2>&1
echo Web Frontend dev server stopped.
echo.

echo ==========================================
echo OpenCut AI has been stopped successfully!
echo ==========================================
echo.
pause
