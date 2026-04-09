@echo off
title AI Time Agent
cd /d "%~dp0"
echo.
echo  Starting AI Time Agent...
echo  Open your browser at: http://localhost:3000
echo  Press Ctrl+C to stop.
echo.
node server.js
pause
