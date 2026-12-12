# =============================================================================
# scripts/allow-firewall.ps1
# Permite el acceso a Nube Privada desde otros equipos de la red local:
#   - Marca la red conectada como Privada (si estaba como Publica).
#   - Crea la regla de entrada TCP 8443 para el perfil Privado.
#
# Requiere una ventana de PowerShell como ADMINISTRADOR: PermitirAccesoRed.bat
# (incluido en el paquete USB) eleva el script por usted.
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [int]$Port = 8443
)

$ErrorActionPreference = 'Stop'
$rule = 'Nube Privada (TCP ' + $Port + ')'

Write-Host '=================================================='
Write-Host ' Nube Privada - acceso desde la red local'
Write-Host '=================================================='
Write-Host ('Equipo: ' + $env:COMPUTERNAME + '   Puerto: ' + $Port)
Write-Host ''

$profiles = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue)
foreach ($profile in $profiles) {
    if ($profile.InterfaceAlias -match 'Tailscale|VPN') { continue }
    if ($profile.NetworkCategory -ne 'Private') {
        try {
            Set-NetConnectionProfile -Name $profile.Name -NetworkCategory Private -ErrorAction Stop
            Write-Host ('  Red "' + $profile.Name + '" marcada como Privada.')
        } catch {
            Write-Host ('  Aviso: no se pudo cambiar la red "' + $profile.Name + '".')
        }
    }
}

$existing = Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host '  La regla de firewall ya existe.'
} else {
    New-NetFirewallRule -DisplayName $rule -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -Profile Private | Out-Null
    Write-Host ('  Regla creada: TCP ' + $Port + ' (perfil Privado).')
}

Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue |
    Select-Object DisplayName, Enabled, Profile, Direction, Action |
    Format-Table -AutoSize

Write-Host ''
Write-Host ('Listo. Desde otro equipo de la red pruebe: Test-NetConnection ' + $env:COMPUTERNAME + ' -Port ' + $Port)
exit 0
