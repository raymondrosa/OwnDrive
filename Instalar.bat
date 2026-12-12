@echo off
REM Instalacion inicial de Nube Privada (certificado TLS, llaves, base de datos y usuario administrador).
REM Doble clic. Requiere Node incluido en el entorno del proyecto (lo detecta solo).
title Nube Privada - Instalacion
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "scripts\setup.ps1" %*
echo.
echo Proceso terminado. Revise los mensajes anteriores.
pause
