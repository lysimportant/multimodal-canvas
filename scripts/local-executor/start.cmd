@echo off
setlocal
chcp 65001 >nul
node "%~dp0launch.mjs"
if errorlevel 1 (
  if not defined CANVAS_EXECUTOR_NO_PAUSE pause
  exit /b 1
)
exit /b 0
