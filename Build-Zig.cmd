@echo off
setlocal
cd /d "%~dp0"
where zig >nul 2>nul
if errorlevel 1 (
  echo Zig 0.17.1 is required to rebuild. End users only need Gemini-Enhanced.exe.
  exit /b 1
)
zig translate-c zig_windows.h -lc > zig_windows_api.zig
if errorlevel 1 exit /b 1
zig fmt launcher.zig zig_win.zig zig_adapter.zig zig_cdp.zig zig_gui.zig
if errorlevel 1 exit /b 1
zig test launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -luser32 -lntdll -O ReleaseSafe --cache-dir .zig-cache --global-cache-dir .zig-global-cache
if errorlevel 1 exit /b 1
zig build-exe launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -luser32 -lntdll --subsystem windows -O ReleaseSafe -femit-bin=Gemini-Workbench-V2.exe --cache-dir .zig-cache --global-cache-dir .zig-global-cache
if errorlevel 1 exit /b 1
zig build-exe launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -luser32 -lntdll --subsystem windows -O ReleaseFast -fstrip -femit-bin=Gemini-Enhanced-Release.exe --cache-dir .zig-cache --global-cache-dir .zig-global-cache
exit /b %ERRORLEVEL%
