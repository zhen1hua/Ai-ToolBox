@echo off
cd /d "%~dp0"

echo ============================================
echo   小马过河Ai-ToolBox  -  一键导入演示示例
echo ============================================
echo.

where node >nul 2>nul
if errorlevel 1 goto noNode

node "scripts\demo\import-demo.mjs" %*
set "DEMO_RC=%ERRORLEVEL%"

echo.
if not "%DEMO_RC%"=="0" (
  echo [!] 导入没有完成，退出码 %DEMO_RC%。上面最后几行就是失败原因。
  echo     如果提示应用正在运行，请从托盘图标右键退出应用后再双击一次。
) else (
  echo [OK] 演示数据已写入，可以关掉这个窗口了。
)
echo.
pause
exit /b %DEMO_RC%

:noNode
echo [!] 没有找到 Node.js，无法运行导入脚本。
echo     请先安装 Node.js（https://nodejs.org），装好后重新双击本文件。
echo.
pause
exit /b 1
