@echo off
setlocal
title AI Gist - Start Dev

set "PROJ_DIR=D:\ai-gist"

if not exist "%PROJ_DIR%\package.json" (
    echo [ERROR] %PROJ_DIR%\package.json not found.
    pause
    exit /b 1
)

echo Starting AI Gist in the background...
echo Log: %PROJ_DIR%\launch.log
start "" wscript.exe "%~dp0launch-silent.vbs"
exit
