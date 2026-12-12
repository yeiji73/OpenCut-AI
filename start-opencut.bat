@echo off
title OpenCut AI Starter
cd /d "%~dp0"

:: =========================================================================
:: Browser Configuration Settings (Configure specific browser if needed)
:: =========================================================================
:: Default: Leave BROWSER_PATH blank to use the OS default browser.
::
:: Example 1 (Chrome Guest Mode - No extensions active):
::   set BROWSER_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
::   set BROWSER_ARGS=--guest
::
:: Example 2 (Chrome Specific Profile):
::   set BROWSER_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
::   set BROWSER_ARGS=--profile-directory="Profile 2"
::
:: Example 3 (Microsoft Edge):
::   set BROWSER_PATH=msedge.exe
::   set BROWSER_ARGS=
:: =========================================================================
set BROWSER_PATH=
set BROWSER_ARGS=

echo ==========================================
echo           OpenCut AI Startup Script
echo ==========================================
echo.

echo Select startup mode:
echo [1] CPU Mode (Default)
echo [2] NVIDIA GPU Mode (CUDA)
echo [3] AMD GPU Mode (ROCm via Atomic Chat on Port 3236)
echo.
set /p mode="Choose mode (1, 2 or 3) [default: 1]: "

set AI_LLM_BACKEND=
set OPENAI_API_BASE=

echo Checking if Docker is running...
docker info >nul 2>&1
if %errorlevel% equ 0 goto DOCKER_ACTIVE

echo Docker Desktop is not running. Launching Docker Desktop...
start "" "C:\Program Files\Docker\Docker\Docker Desktop.exe"
echo Waiting for Docker to start (this may take up to 60 seconds)...
set count=0

:wait_docker
timeout /t 3 /nobreak >nul
set /a count+=1
docker info >nul 2>&1
if %errorlevel% equ 0 (
    echo Docker is now ready!
    goto DOCKER_ACTIVE
)
if %count% geq 20 (
    echo.
    echo [ERROR] Docker Desktop failed to start in time.
    echo Please start it manually and run this script again.
    echo.
    pause
    exit /b
)
goto wait_docker

:DOCKER_ACTIVE

if "%mode%"=="2" goto GPU_MODE
if "%mode%"=="3" goto AMD_MODE
goto CPU_MODE

:GPU_MODE
echo [1/3] Starting backend services (Docker GPU)...
docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d --build
goto DOCKER_DONE

:AMD_MODE
echo [1/3] Setting up AMD GPU (ROCm via Atomic Chat)...
set AI_LLM_BACKEND=openai
set OPENAI_API_BASE=http://host.docker.internal:3236/v1
echo Starting backend services (Docker CPU for other services)...
docker compose up -d
goto DOCKER_DONE

:CPU_MODE
echo [1/3] Starting backend services (Docker CPU)...
docker compose up -d
goto DOCKER_DONE

:DOCKER_DONE

if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Failed to start Docker.
    echo Please make sure Docker Desktop is running.
    echo.
    pause
    exit /b
)
echo.

echo [2/3] Starting Web Frontend dev server...
start "OpenCut-AI Dev Server" cmd /k "bun run dev:web"
echo.

echo [3/3] Opening editor in browser...
timeout /t 5 /nobreak >nul
if defined BROWSER_PATH (
    start "" "%BROWSER_PATH%" %BROWSER_ARGS% http://localhost:3000
) else (
    start http://localhost:3000
)

echo.
echo ==========================================
echo OpenCut AI has been started successfully!
echo To stop the dev server, close the other cmd
echo window or press Ctrl + C in it.
echo ==========================================
echo.
pause
