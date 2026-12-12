@echo off
setlocal DisableDelayedExpansion
set "NODE_OPTIONS="
set "NODE_PATH="
"%~dp0..\runtime\node.exe" "%~dp0installer.mjs" rollback
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
