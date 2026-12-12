@echo off
REM Arranca el servidor de Nube Privada en segundo plano y comprueba /api/health.
title Nube Privada - Iniciar
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "scripts\start.ps1" %*
echo.
pause
