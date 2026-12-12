@echo off
REM Detiene el servidor de Nube Privada lanzado por Iniciar.bat.
title Nube Privada - Detener
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "scripts\stop.ps1" %*
echo.
pause
