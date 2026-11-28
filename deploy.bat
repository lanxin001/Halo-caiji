@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Building and starting halo-publisher from: %cd%
docker compose up -d --build
echo.
echo If build succeeded, open: http://localhost:3789/
pause
