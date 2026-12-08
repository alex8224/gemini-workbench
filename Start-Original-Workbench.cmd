@echo off
setlocal
cd /d "%~dp0"
echo Close the existing enhanced launcher before starting this one.
echo This uses the original Gemini installation and your existing login.
echo Local programs with CDP access can control this account session.
echo Ctrl+C unloads both helpers; it does not close Gemini or port 9222.
echo Rollback: close this launcher and use Start-Original-Enhanced.cmd.
"%~dp0Gemini-Workbench.exe" --original --default-profile
if errorlevel 1 pause
