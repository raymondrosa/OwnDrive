# =============================================================================
# scripts/healthcheck.ps1
# Comprueba GET /api/health del servidor de Nube Privada.
#
# - Usa System.Net.HttpWebRequest de forma SÍNCRONA con su propio
#   ServerCertificateValidationCallback: la validación del certificado se
#   acepta únicamente para este autodiagnóstico LOCAL contra 127.0.0.1 /
#   localhost (el servidor usa un certificado autofirmado generado por
#   make-cert.ps1). No se usa para tráfico real ni para verificar identidad.
#   (Invoke-WebRequest + ServerCertificateValidationCallback falla en
#   PowerShell 5.1 por el runspace del callback; por eso se usa HttpWebRequest.)
# - Imprime un JSON con el resultado (salvo -Quiet).
# - Código de salida: 0 si el servidor responde ok=true, 1 en caso contrario.
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\healthcheck.ps1
#   powershell ... -File scripts\healthcheck.ps1 -Url https://mi-pc:8443 -Quiet
#   powershell ... -File scripts\healthcheck.ps1 -DataDir "D:\Nube" -TimeoutSec 3
# =============================================================================

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$DataDir,
    [string]$Url,
    [int]$TimeoutSec = 5,
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib.ps1')

$DataDir = Resolve-NpDataDir -DataDir $DataDir

if (-not $Url) {
    $Url = Get-NpServerUrl -DataDir $DataDir
}
$Url = $Url.TrimEnd('/')
if ($Url -notmatch '/api/health$') {
    $Url = $Url + '/api/health'
}

# Un servidor Node moderno negocia TLS 1.2+; PS 5.1 necesita fijarlo.
try {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
} catch {
    # se deja la configuración por defecto
}

$result = [ordered]@{
    ok      = $false
    url     = $Url
    status  = $null
    version = $null
    error   = $null
    time    = (Get-Date).ToString('o')
}
$exitCode = 1
$response = $null
$reader = $null

try {
    $request = [System.Net.HttpWebRequest]::Create($Url)
    $request.Method = 'GET'
    $request.Timeout = [Math]::Max(1000, $TimeoutSec * 1000)
    $request.ReadWriteTimeout = [Math]::Max(1000, $TimeoutSec * 1000)
    $request.UserAgent = 'NubePrivada-HealthCheck/1.0'
    $request.Accept = 'application/json'
    # Autodiagnóstico local: se acepta el certificado autofirmado SOLO aquí.
    $request.ServerCertificateValidationCallback = {
        param($sender, $certificate, $chain, $sslPolicyErrors)
        return $true
    }

    $response = $request.GetResponse()
    $status = [int]$response.StatusCode
    $reader = New-Object System.IO.StreamReader($response.GetResponseStream())
    $content = $reader.ReadToEnd()
    $result.status = $status

    $body = $null
    try {
        $body = $content | ConvertFrom-Json
    } catch {
        $body = $null
    }
    if ($status -ge 200 -and $status -lt 300 -and $body -and $body.ok -eq $true) {
        $result.ok = $true
        $result.version = [string]$body.version
        $exitCode = 0
    } else {
        $result.error = 'La respuesta de /api/health no contiene ok=true (HTTP ' + $status + ').'
    }
} catch [System.Net.WebException] {
    $webException = $_.Exception
    if ($webException.Response) {
        try {
            $result.status = [int]$webException.Response.StatusCode
        } catch {
            $result.status = $null
        }
    }
    $result.error = $webException.Message
    $exitCode = 1
} catch {
    $result.error = $_.Exception.Message
    $exitCode = 1
} finally {
    if ($reader) {
        try { $reader.Close() } catch { }
    }
    if ($response) {
        try { $response.Close() } catch { }
    }
}

if (-not $Quiet) {
    Write-Output ($result | ConvertTo-Json -Compress)
}
exit $exitCode
