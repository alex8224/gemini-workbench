@echo off
setlocal
cd /d "%~dp0"
echo Close other enhanced launchers and the CDP test copy first.
echo WARNING: This uses your original default profile and existing login.
echo Local programs with CDP access can control your real account session.
echo Exit Gemini to close port 9222. Ctrl+C only unloads the helper.
echo Fallback: Start-Original-Isolated.cmd uses a separate profile.
"%~dp0Gemini-Enhanced-Release.exe" --original --default-profile
if errorlevel 1 pause
