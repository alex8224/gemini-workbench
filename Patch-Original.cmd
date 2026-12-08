@echo off
setlocal
cd /d "%~dp0"
echo Close the original Gemini before patching. A verified backup will be kept.
"%~dp0Gemini-Enhanced-Release.exe" --patch-original
if errorlevel 1 (
  echo Patch failed. Check state/status-zig.json and original-transaction.json.
) else (
  echo Patch installed. Use Start-Original-Enhanced.cmd to load the helper.
)
pause
