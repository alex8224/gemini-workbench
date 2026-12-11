@echo off
rem Verify Gemini 1.26.0 through the isolated copy.
rem   Start-1.26.0.cmd          stop current clients, install a pending build, launch 1.26.0
rem   Start-1.26.0.cmd check    report the current state without stopping or starting anything
setlocal
cd /d "%~dp0"

if /i "%~1"=="check" goto check

echo [1/4] Stopping Gemini and enhanced launchers...
taskkill /IM "Gemini-Workbench-V2.exe" /F >nul 2>nul
taskkill /IM "Gemini-Workbench.exe" /F >nul 2>nul
taskkill /IM "Gemini.exe" /F >nul 2>nul
timeout /t 1 /nobreak >nul 2>nul

if exist "Gemini-Workbench-V2-next.exe" (
  echo [2/4] Installing the freshly built launcher...
  copy /y "Gemini-Workbench-V2-next.exe" "Gemini-Workbench-V2.exe" >nul
  if errorlevel 1 (
    echo ERROR: could not replace Gemini-Workbench-V2.exe ^(still running?^).
    goto fail
  )
  del /q "Gemini-Workbench-V2-next.exe" >nul 2>nul
  del /q "Gemini-Workbench-V2-next.pdb" >nul 2>nul
) else (
  echo [2/4] No pending build; using the installed launcher.
)

if not exist "app-1.26.0\Gemini.exe" (
  echo ERROR: app-1.26.0 is missing.
  echo        Build it first: Gemini-Workbench-V2.exe --source app-1.26.0 --prepare
  goto fail
)

echo [3/4] Starting Gemini 1.26.0 (first run signs in to a fresh profile)...
start "" "%~dp0Gemini-Workbench-V2.exe" --source app-1.26.0
timeout /t 6 /nobreak >nul 2>nul

echo [4/4] Status
echo.
call :status
echo.
echo Expect: version 1.26.0, page_state mode=manual panel=ready model=found,
echo and port 9222 owned by app-1.26.0\Gemini.exe on 127.0.0.1 only.
echo Sign in on first run; the panel appears once the Gemini page has loaded.
goto end

:check
echo [check] Nothing is stopped or started by this mode.
if exist "Gemini-Workbench-V2-next.exe" (
  echo Pending build: Gemini-Workbench-V2-next.exe ^(will be installed^)
) else (
  echo Pending build: none
)
if exist "app-1.26.0\Gemini.exe" (
  echo Isolated copy: app-1.26.0 present
) else (
  echo Isolated copy: MISSING - run --source app-1.26.0 --prepare
)
if exist "profile-1.26.0" (
  echo Profile: profile-1.26.0 present
) else (
  echo Profile: profile-1.26.0 will be created on first launch
)
echo.
call :status
goto end

:status
if exist "state\status-zig.json" (
  echo Status: state\status-zig.json
  type "state\status-zig.json"
) else (
  echo Status: state\status-zig.json not found
)
echo.
echo Port 9222 listeners:
netstat -ano | findstr ":9222" | findstr "LISTENING"
if errorlevel 1 echo   none
exit /b 0

:fail
echo.
echo Aborted.
if "%~1"=="" pause
exit /b 1

:end
endlocal
exit /b 0
