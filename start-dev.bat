@echo off
setlocal
title XiaomaGuohe Ai-ToolBox - Start Dev

set "PROJ_DIR=D:\小马过河Ai-ToolBox"

if not exist "%PROJ_DIR%\package.json" (
    echo [ERROR] %PROJ_DIR%\package.json not found.
    pause
    exit /b 1
)

echo Starting XiaomaGuohe Ai-ToolBox in the background...
echo Log: %PROJ_DIR%\launch.log
start "" wscript.exe "%~dp0launch-silent.vbs"
exit
