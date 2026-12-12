# =============================================================================
# scripts/make-cert.ps1
# Genera el certificado TLS autofirmado de Nube Privada usando el módulo PKI
# de PowerShell 5.1 (New-SelfSignedCertificate).
#
#   - PFX (clave privada + certificado)  : <dataDir>\certs\server.pfx
#   - Frase de paso aleatoria            : <dataDir>\certs\server.pfx.pass
#   - Certificado público en PEM         : <dataDir>\certs\server.crt
#     (este archivo es la CA en la que confían el navegador y el agente de sync)
#
# SAN: localhost, 127.0.0.1, nombre del equipo, IP de LAN detectada y las
# adicionales indicadas con -ExtraDnsName / -ExtraIpAddress (por ejemplo el
# nombre y la IP 100.x de un tailnet de Tailscale para acceso remoto).
# RSA 3072, SHA256, validez 3 años.
#
# Idempotente: si ya existe el certificado no hace nada (use -Force para
# regenerarlo). No exporta la clave privada a PEM (PowerShell 5.1 no puede).
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-cert.ps1
#   powershell ... -File scripts\make-cert.ps1 -DataDir D:\Nube -Force
#   powershell ... -File scripts\make-cert.ps1 -Force -ExtraDnsName "equipo.tailnet.ts.net" -ExtraIpAddress "100.64.0.5"
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$DataDir,
    [switch]$Force,
    [string[]]$ExtraDnsName = @(),
    [string[]]$ExtraIpAddress = @()
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$DataDir = Resolve-NpDataDir -DataDir $DataDir
$certsDir = Join-Path $DataDir 'certs'
$pfxPath = Join-Path $certsDir 'server.pfx'
$passPath = Join-Path $certsDir 'server.pfx.pass'
$crtPath = Join-Path $certsDir 'server.crt'

if (-not (Test-Path -LiteralPath $certsDir)) {
    New-Item -ItemType Directory -Path $certsDir -Force | Out-Null
}

if ((-not $Force) -and
    (Test-Path -LiteralPath $pfxPath) -and
    (Test-Path -LiteralPath $passPath) -and
    (Test-Path -LiteralPath $crtPath)) {
    Write-NpOk ('El certificado ya existe: ' + $pfxPath)
    Write-NpInfo 'Use -Force para regenerarlo (después habrá que volver a confiar en el nuevo server.crt).'
    exit 0
}

try {
    Import-Module PKI -ErrorAction Stop
} catch {
    throw 'El módulo PKI de PowerShell 5.1 no está disponible; no se puede generar el certificado.'
}

# --- Nombres e IPs del certificado -----------------------------------------
$hostName = $env:COMPUTERNAME
if (-not $hostName) {
    $hostName = [System.Net.Dns]::GetHostName()
}

$ipList = New-Object System.Collections.Generic.List[string]
try {
    $detected = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
        Where-Object {
            $_.IPAddress -notlike '127.*' -and
            $_.IPAddress -notlike '169.254.*' -and
            $_.PrefixOrigin -ne 'WellKnown' -and
            $_.InterfaceAlias -notlike '*Loopback*'
        } |
        Select-Object -ExpandProperty IPAddress)
    foreach ($address in $detected) {
        [void]$ipList.Add([string]$address)
    }
} catch {
    Write-NpWarn ('No se pudieron detectar las IP de red: ' + $_.Exception.Message)
}
if (-not $ipList.Contains('127.0.0.1')) {
    [void]$ipList.Add('127.0.0.1')
}

$dnsNames = New-Object System.Collections.Generic.List[string]
[void]$dnsNames.Add('localhost')
[void]$dnsNames.Add($hostName)

# Nombres e IPs adicionales (por ejemplo, tailnet de Tailscale).
foreach ($extra in $ExtraDnsName) {
    if ([string]::IsNullOrWhiteSpace($extra)) { continue }
    $name = $extra.Trim()
    if ($name -match '\s') { throw ('Nombre DNS adicional invalido: ' + $extra) }
    if (-not $dnsNames.Contains($name)) { [void]$dnsNames.Add($name) }
}
foreach ($extra in $ExtraIpAddress) {
    if ([string]::IsNullOrWhiteSpace($extra)) { continue }
    $ipText = $extra.Trim()
    $parsed = $null
    if (-not [System.Net.IPAddress]::TryParse($ipText, [ref]$parsed)) {
        throw ('IP adicional invalida: ' + $extra)
    }
    $canonical = $parsed.ToString()
    if (-not $ipList.Contains($canonical)) { [void]$ipList.Add($canonical) }
}

$sanEntries = New-Object System.Collections.Generic.List[string]
foreach ($name in $dnsNames) {
    [void]$sanEntries.Add('DNS=' + $name)
}
foreach ($address in $ipList) {
    [void]$sanEntries.Add('IPAddress=' + $address)
}
$sanText = ($sanEntries -join '&')

# SAN (2.5.29.17) + serverAuth EKU (2.5.29.37) + BasicConstraints CA=TRUE
# (2.5.29.19). iOS/macOS exigen que el certificado sea una CA para poder
# confiar en el como autoridad raiz; Windows y Android lo aceptan igual.
$extensions = @(
    ('2.5.29.17={text}' + $sanText),
    '2.5.29.37={text}1.3.6.1.5.5.7.3.1',
    '2.5.29.19={critical}{text}CA=1'
)

$notAfter = (Get-Date).AddYears(3)
Write-NpInfo ('Generando certificado RSA 3072/SHA256 para ' + ($dnsNames -join ', ') + ' / ' + ($ipList -join ', '))

try {
    $cert = New-SelfSignedCertificate `
        -Subject ('CN=' + $hostName) `
        -CertStoreLocation 'Cert:\CurrentUser\My' `
        -KeyAlgorithm RSA `
        -KeyLength 3072 `
        -HashAlgorithm SHA256 `
        -KeyExportPolicy Exportable `
        -KeyUsage DigitalSignature, KeyEncipherment, CertSign, CRLSign `
        -NotAfter $notAfter `
        -TextExtension $extensions
} catch {
    throw ('No se pudo crear el certificado autofirmado: ' + $_.Exception.Message)
}

# --- Frase de paso aleatoria ------------------------------------------------
$random = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$bytes = New-Object byte[] 32
$random.GetBytes($bytes)
$random.Dispose()
$passphrase = [Convert]::ToBase64String($bytes)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($passPath, $passphrase, $utf8NoBom)

# Restringir la ACL del archivo con la frase de paso (mejor esfuerzo).
try {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls.exe $passPath /inheritance:r /grant:r ('"' + $identity + ':(R,W)"') | Out-Null
} catch {
    Write-NpWarn 'No se pudo restringir la ACL de server.pfx.pass (el certificado seguirá siendo válido).'
}

# --- Exportar PFX y certificado público PEM --------------------------------
$securePass = ConvertTo-SecureString -String $passphrase -AsPlainText -Force
try {
    Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $securePass | Out-Null
} catch {
    throw ('No se pudo exportar el PFX: ' + $_.Exception.Message)
}

$certBytes = $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
$base64 = [Convert]::ToBase64String($certBytes)
$builder = New-Object System.Text.StringBuilder
[void]$builder.AppendLine('-----BEGIN CERTIFICATE-----')
$offset = 0
while ($offset -lt $base64.Length) {
    $length = [Math]::Min(64, $base64.Length - $offset)
    [void]$builder.AppendLine($base64.Substring($offset, $length))
    $offset += $length
}
[void]$builder.AppendLine('-----END CERTIFICATE-----')
[System.IO.File]::WriteAllText($crtPath, $builder.ToString(), $utf8NoBom)

# El almacén del usuario no necesita conservar la clave privada: ya está en el PFX.
$thumbprint = $cert.Thumbprint
try {
    Remove-Item -LiteralPath ('Cert:\CurrentUser\My\' + $thumbprint) -Force -ErrorAction Stop
} catch {
    Write-NpWarn ('No se pudo quitar el certificado temporal del almacén del usuario: ' + $_.Exception.Message)
}

# --- Comprobación final -----------------------------------------------------
foreach ($file in @($pfxPath, $passPath, $crtPath)) {
    if (-not (Test-Path -LiteralPath $file)) {
        throw ('No se generó el archivo esperado: ' + $file)
    }
}
try {
    $check = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($crtPath)
    $check.Reset()
} catch {
    throw ('El certificado público generado no se puede leer: ' + $_.Exception.Message)
}

Write-NpOk 'Certificado generado correctamente.'
Write-Host ('  PFX (servidor)     : ' + $pfxPath)
Write-Host ('  Frase de paso      : ' + $passPath + '  (no se muestra; archivo restringido)')
Write-Host ('  Certificado público: ' + $crtPath)
Write-Host ('  Huella SHA1        : ' + $thumbprint)
Write-Host ('  Nombres (SAN)      : ' + ($dnsNames -join ', '))
Write-Host ('  IPs (SAN)          : ' + ($ipList -join ', '))
Write-Host ('  Válido hasta       : ' + $notAfter.ToString('yyyy-MM-dd'))
Write-Host ''
Write-NpInfo 'Para confiar en el certificado en ESTE equipo (usuario actual):'
Write-Host ('  Import-Certificate -FilePath "' + $crtPath + '" -CertStoreLocation "Cert:\CurrentUser\Root"')
Write-NpInfo 'Para otros equipos de la red: copie server.crt e impórtelo en "Entidades de certificación raíz de confianza" del usuario actual.'
Write-NpInfo 'El servidor usará server.pfx y server.pfx.pass; el agente de sync usará server.crt como CA (caFile).'
exit 0
