# =============================================================================
# scripts/set-instance-name.ps1
# Cambia el nombre visible de la instancia (instanceName) en <dataDir>\config.json.
# No toca datos, usuarios, certificados ni tareas programadas. El servidor debe
# reiniciarse despues para mostrar el nombre nuevo en el log/CLI.
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\set-instance-name.ps1 -Name "OwnDrive"
#   ... -DataDir D:\Nube -Name "Mi nube"
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Name,
    [string]$DataDir
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$DataDir = Resolve-NpDataDir -DataDir $DataDir
$configPath = Join-Path $DataDir 'config.json'
if (-not (Test-Path -LiteralPath $configPath)) {
    throw ('No existe ' + $configPath + '. Instale o restaure la instancia primero.')
}
$trimmed = $Name.Trim()
if (-not $trimmed) { throw 'El nombre no puede estar vacio.' }
if ($trimmed.Length -gt 60) { throw 'El nombre no puede superar 60 caracteres.' }

$config = Get-NpConfig -DataDir $DataDir
$config.instanceName = $trimmed
Write-NpJsonFile -Path $configPath -Object $config
Write-NpOk ('Nombre de la instancia: ' + $trimmed)
Write-NpInfo ('Configuracion: ' + $configPath)
Write-NpInfo 'Reinicie el servidor (stop.ps1 + start.ps1) para aplicarlo en el log y el CLI.'
exit 0
