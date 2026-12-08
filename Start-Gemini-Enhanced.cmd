@echo off
setlocal
cd /d "%~dp0"
if not exist "%~dp0Gemini-Enhanced.exe" (
  echo Gemini-Enhanced.exe is missing. Build or restore the native launcher.
  pause
  exit /b 1
)
"%~dp0Gemini-Enhanced.exe" %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" pause
exit /b %RESULT%
