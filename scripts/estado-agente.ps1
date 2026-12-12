# =============================================================================
# scripts/estado-agente.ps1
# Muestra el estado del agente de sincronizacion y de su token.
#
# Uso (en la laptop, desde cualquier carpeta):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\estado-agente.ps1
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$repo = Get-NpRepoRoot
$node = Get-NpNodePath -RepositoryRoot $repo
$agent = Join-Path $repo 'sync\sync-agent.js'
if (-not (Test-Path -LiteralPath $agent)) {
    throw ('No se encontro ' + $agent)
}
& $node $agent status
exit $LASTEXITCODE