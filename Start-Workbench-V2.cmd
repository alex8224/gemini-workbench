@echo off
setlocal
cd /d "%~dp0"
echo Close other enhanced launchers before starting V2.
echo This uses the verified isolated Gemini copy and its existing profile.
echo V2: idle zero-height capsule, inline approval, New task.
echo Usage: visit native Usage limits, then return in-page; snapshots expire after 5 minutes.
echo Ctrl+C unloads both helpers; exit Gemini to close CDP port 9222.
"%~dp0Gemini-Workbench-V2.exe"
if errorlevel 1 pause
