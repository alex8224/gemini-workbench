@echo off
setlocal
cd /d "%~dp0"
echo Close the original Gemini and its enhanced launcher before restoring.
"%~dp0Gemini-Enhanced-Release.exe" --restore-original
if errorlevel 1 (
  echo Restore failed. Do not delete original-backup-1.24.1. Check state/status-zig.json.
) else (
  echo Original EXE and ASAR restored and verified. Backup retained.
)
pause
