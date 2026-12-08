@echo off
setlocal
cd /d "%~dp0"
echo Close Gemini and other enhanced launchers first.
echo This uses original-debug-profile, NOT your original account profile.
"%~dp0Gemini-Enhanced-Release.exe" --original
if errorlevel 1 pause
