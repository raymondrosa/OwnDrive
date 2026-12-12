# =============================================================================
# scripts/lib.ps1
# Funciones comunes de los scripts de operación de Nube Privada.
# Se carga con:  . (Join-Path $PSScriptRoot 'lib.ps1')
# PowerShell 5.1 — sin dependencias externas.
# =============================================================================

$script:NpScriptsDir = $PSScriptRoot

# --- Rutas ------------------------------------------------------------------

function Get-NpRepoRoot {
    <# Devuelve la raíz del repositorio (carpeta padre de scripts\). #>
    return (Split-Path -Path $script:NpScriptsDir -Parent)
}

function Resolve-NpDataDir {
    <#
    .SYNOPSIS
      Resuelve el dataDir igual que server/config.js:
      parámetro -DataDir -> variable NP_DATA_DIR -> %LOCALAPPDATA%\NubePrivada.
    #>
    param(
        [string]$DataDir
    )
    if ($DataDir) {
        $candidate = $DataDir
    } elseif ($env:NP_DATA_DIR) {
        $candidate = $env:NP_DATA_DIR
    } elseif ($env:LOCALAPPDATA) {
        $candidate = Join-Path $env:LOCALAPPDATA 'NubePrivada'
    } else {
        $candidate = Join-Path $HOME 'AppData\Local\NubePrivada'
    }
    return [System.IO.Path]::GetFullPath($candidate)
}

function Get-NpNodePath {
    <#
    .SYNOPSIS
      Resuelve el ejecutable de Node: NP_NODE -> Program Files -> DSH -> PATH.
    #>
    param(
        [string]$RepositoryRoot
    )
    if ($env:NP_NODE -and (Test-Path -LiteralPath $env:NP_NODE)) {
        return [System.IO.Path]::GetFullPath($env:NP_NODE)
    }
    $nodeCandidates = @()
    if ($env:ProgramFiles) { $nodeCandidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
    if (${env:ProgramFiles(x86)}) { $nodeCandidates += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
    if ($env:USERPROFILE) { $nodeCandidates += (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe') }
    foreach ($candidate in $nodeCandidates) {
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    if (Test-Path -LiteralPath $dshNode) {
        return $dshNode
    }
    $command = Get-Command node -ErrorAction SilentlyContinue
    if ($command) {
        return $command.Source
    }
    throw 'No se encontró Node.js. Instálelo o defina la variable de entorno NP_NODE con la ruta de node.exe.'
}

function Get-NpLanIp {
    <# Devuelve la primera IP IPv4 de LAN detectada, o $null. #>
    $ip = $null
    try {
        $ip = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
            Where-Object {
                $_.IPAddress -notlike '127.*' -and
                $_.IPAddress -notlike '169.254.*' -and
                $_.PrefixOrigin -ne 'WellKnown' -and
                $_.InterfaceAlias -notlike '*Loopback*'
            } |
            Select-Object -First 1 -ExpandProperty IPAddress)
    } catch {
        $ip = $null
    }
    if ($ip -and $ip.Count -gt 0) {
        return [string]$ip[0]
    }
    try {
        $addresses = [System.Net.Dns]::GetHostAddresses([System.Net.Dns]::GetHostName())
        foreach ($address in $addresses) {
            if ($address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
                return $address.IPAddressToString
            }
        }
    } catch {
        # sin red disponible
    }
    return $null
}

# --- Permisos ---------------------------------------------------------------

function Test-NpAdmin {
    <# Indica si la sesión actual se ejecuta con privilegios de administrador. #>
    try {
        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

# --- Salida -----------------------------------------------------------------

function Write-NpInfo {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ('[NubePrivada] ' + $Message) -ForegroundColor Cyan
}

function Write-NpOk {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ('[OK] ' + $Message) -ForegroundColor Green
}

function Write-NpWarn {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ('[AVISO] ' + $Message) -ForegroundColor Yellow
}

function Write-NpErr {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ('[ERROR] ' + $Message) -ForegroundColor Red
}

# --- Secretos por consola ---------------------------------------------------

function Read-NpSecret {
    <#
    .SYNOPSIS
      Pide un secreto por consola sin eco y devuelve una cadena en claro.
      La cadena solo debe usarse para enviarla por stdin a un proceso hijo.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Prompt
    )
    $secure = Read-Host -Prompt $Prompt -AsSecureString
    $pointer = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
}

function Read-NpSecretTwice {
    <# Pide un secreto dos veces y comprueba que coincida. #>
    param(
        [Parameter(Mandatory = $true)][string]$Prompt,
        [int]$MinLength = 12
    )
    $first = Read-NpSecret -Prompt $Prompt
    if (-not $first -or $first.Length -lt $MinLength) {
        throw ('El valor debe tener al menos ' + $MinLength + ' caracteres.')
    }
    $second = Read-NpSecret -Prompt ($Prompt + ' (repita)')
    if ($first -ne $second) {
        throw 'Los valores no coinciden.'
    }
    return $first
}

# --- Configuración y archivos ----------------------------------------------

function Get-NpConfig {
    <# Lee <dataDir>\config.json y lo convierte desde JSON, o devuelve $null. #>
    param(
        [Parameter(Mandatory = $true)][string]$DataDir
    )
    $configPath = Join-Path $DataDir 'config.json'
    if (-not (Test-Path -LiteralPath $configPath)) {
        return $null
    }
    $raw = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8
    return ($raw | ConvertFrom-Json)
}

function Write-NpJsonFile {
    <#
    .SYNOPSIS
      Escribe un archivo JSON en UTF-8 SIN BOM (imprescindible para JSON.parse).
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Object,
        [int]$Depth = 8
    )
    $directory = Split-Path -Path $Path -Parent
    if ($directory -and -not (Test-Path -LiteralPath $directory)) {
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
    }
    $json = $Object | ConvertTo-Json -Depth $Depth
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $json + [Environment]::NewLine, $encoding)
}

# --- Proceso del servidor ---------------------------------------------------

function Get-NpPidPath {
    param([Parameter(Mandatory = $true)][string]$DataDir)
    return (Join-Path $DataDir 'run\server.pid')
}

function Read-NpPid {
    <# Lee el PID del servidor; devuelve $null si no existe o es inválido. #>
    param([Parameter(Mandatory = $true)][string]$DataDir)
    $pidPath = Get-NpPidPath -DataDir $DataDir
    if (-not (Test-Path -LiteralPath $pidPath)) {
        return $null
    }
    $raw = (Get-Content -LiteralPath $pidPath -Raw -ErrorAction SilentlyContinue)
    if (-not $raw) {
        return $null
    }
    $parsed = 0
    if ([int]::TryParse($raw.Trim(), [ref]$parsed) -and $parsed -gt 0) {
        return $parsed
    }
    return $null
}

function Invoke-NpHealthCheck {
    <#
    .SYNOPSIS
      Lanza healthcheck.ps1 y devuelve $true si el servidor responde.
      Si se indica -Url se comprueba esa URL; si no, healthcheck.ps1 usa la
      URL pública de config.json.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$DataDir,
        [string]$Url,
        [int]$TimeoutSec = 5
    )
    $health = Join-Path $script:NpScriptsDir 'healthcheck.ps1'
    if (-not (Test-Path -LiteralPath $health)) {
        return $false
    }
    $arguments = @(
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', $health,
        '-DataDir', $DataDir,
        '-TimeoutSec', $TimeoutSec,
        '-Quiet'
    )
    if ($Url) {
        $arguments += @('-Url', $Url)
    }
    & powershell.exe @arguments
    return ($LASTEXITCODE -eq 0)
}

function Get-NpLocalUrl {
    <# URL local (localhost) del servidor según config.json, para autodiagnóstico. #>
    param(
        [Parameter(Mandatory = $true)][string]$DataDir
    )
    $config = Get-NpConfig -DataDir $DataDir
    $scheme = 'https'
    $port = 8443
    if ($config) {
        if ($config.tls -and $config.tls.enabled -eq $false) {
            $scheme = 'http'
        }
        if ($config.port) {
            $port = [int]$config.port
        }
    }
    return ('{0}://127.0.0.1:{1}' -f $scheme, $port)
}

# --- Ejecución del CLI de Node ---------------------------------------------

function Invoke-NpNodeCli {
    <#
    .SYNOPSIS
      Ejecuta server/cli.js con el Node detectado.
      $StandardInput (si se indica) se envía por stdin (nunca por la línea de comandos).
      Devuelve el código de salida del proceso.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$DataDir,
        [Parameter(Mandatory = $true)][string]$RepositoryRoot,
        [Parameter(Mandatory = $true)][string[]]$CliArguments,
        [string]$StandardInput = $null
    )
    $node = Get-NpNodePath -RepositoryRoot $RepositoryRoot
    $cli = Join-Path $RepositoryRoot 'server\cli.js'
    if (-not (Test-Path -LiteralPath $cli)) {
        throw ('No se encontró ' + $cli + '. Ejecute primero el agente que crea server/cli.js.')
    }
    $previousDataDir = $env:NP_DATA_DIR
    $previousEncoding = $OutputEncoding
    try {
        $env:NP_DATA_DIR = $DataDir
        $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
        if ($null -ne $StandardInput) {
            # La salida estándar del hijo se envía al host para no contaminar el
            # valor de retorno (stderr va directo a la consola): esta función
            # SOLO devuelve el código de salida entero.
            $StandardInput | & $node $cli @CliArguments | Out-Host
        } else {
            & $node $cli @CliArguments | Out-Host
        }
        $exitCode = $LASTEXITCODE
        if ($null -eq $exitCode) {
            throw ('No se pudo ejecutar el CLI de Node: ' + $node + ' ' + $cli)
        }
        return [int]$exitCode
    } finally {
        $env:NP_DATA_DIR = $previousDataDir
        $OutputEncoding = $previousEncoding
    }
}

function Get-NpServerUrl {
    <# URL base del servidor a partir de config.json (o el valor por defecto). #>
    param(
        [Parameter(Mandatory = $true)][string]$DataDir
    )
    $config = Get-NpConfig -DataDir $DataDir
    if ($config -and $config.publicBaseUrl) {
        return ([string]$config.publicBaseUrl).TrimEnd('/')
    }
    $scheme = 'https'
    $port = 8443
    if ($config) {
        if ($config.tls -and $config.tls.enabled -eq $false) {
            $scheme = 'http'
        }
        if ($config.port) {
            $port = [int]$config.port
        }
    }
    return ('{0}://127.0.0.1:{1}' -f $scheme, $port)
}

function Get-NpPort {
    <# Puerto del servidor según config.json (8443 por defecto). #>
    param(
        [Parameter(Mandatory = $true)][string]$DataDir
    )
    $config = Get-NpConfig -DataDir $DataDir
    if ($config -and $config.port) {
        return [int]$config.port
    }
    return 8443
}
