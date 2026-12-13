# Install Browser Agent Shell on Windows.
#
# What this does, and nothing else:
#
#   1. checks Node 22 or newer, and points at winget if it is missing
#   2. writes %LOCALAPPDATA%\browser-agent-shell\native-host.cmd, a launcher that
#      names node.exe by absolute path
#   3. writes the host manifest JSON next to it
#   4. registers that manifest in the per-user registry key of Chrome, Chromium,
#      Edge and Brave
#
# Why the launcher exists: Chrome starts a native host with no shell, so a `.mjs`
# file is not executable and `node` is not on the PATH it sees. The .cmd names the
# interpreter absolutely.
#
# Why the registry: Windows has no NativeMessagingHosts folder. Each browser reads
# HKEY_CURRENT_USER\Software\<vendor>\<browser>\NativeMessagingHosts\<host name>, and
# the value's data is the path of the manifest.
#
# What this does NOT do: install Node. It checks, and tells you the winget command.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File install-windows.ps1
#   powershell -ExecutionPolicy Bypass -File install-windows.ps1 -DryRun
#   powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Uninstall

param(
    [switch]$DryRun,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$HostName = 'com.browser_agent_shell'
$StateDir = Join-Path $env:LOCALAPPDATA 'browser-agent-shell'
$ManifestPath = Join-Path $StateDir "$HostName.json"
$LauncherPath = Join-Path $StateDir 'native-host.cmd'

$Root = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$DaemonEntry = Join-Path $Root 'daemon\native-host.mjs'

# The four browsers and their registry parents. Kept identical to
# WIN_REGISTRY_KEYS in extension/src/install-host.mjs; a test there fails if the two
# drift, which is why the list is written out rather than derived at runtime.
$RegistryBases = @(
    'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
    'HKCU:\Software\Chromium\NativeMessagingHosts',
    'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts',
    'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts'
)

function Write-Step($message) { Write-Host $message }

if ($Uninstall) {
    if ($DryRun) {
        Write-Step "Would remove the registry values and $StateDir"
        exit 0
    }
    foreach ($base in $RegistryBases) {
        $key = Join-Path $base $HostName
        if (Test-Path $key) {
            Remove-Item -Path $key -Recurse -Force
            Write-Step "removed $key"
        }
    }
    if (Test-Path $StateDir) {
        Remove-Item -Path $StateDir -Recurse -Force
        Write-Step "removed $StateDir"
    }
    exit 0
}

# 1. Node, by absolute path. Chrome will need it without a PATH.
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Error @"
Node is not installed. Get Node 22 or newer:

    winget install OpenJS.NodeJS.LTS

Then open a new terminal so PATH picks it up, and run this script again.
"@
    exit 1
}

$nodeVersion = (& $node.Source --version) -replace '^v', ''
$major = [int]($nodeVersion.Split('.')[0])
if ($major -lt 22) {
    Write-Error "Node 22 or newer is required; this is v$nodeVersion. winget upgrade OpenJS.NodeJS.LTS"
    exit 1
}

Write-Step "Node v$nodeVersion at $($node.Source)"

if (-not (Test-Path $DaemonEntry)) {
    Write-Error "daemon\native-host.mjs is missing next to this script. Clone the whole repository, not just the installer."
    exit 1
}

# 2. The launcher. `chcp 65001` so a non-ASCII path in the JSON survives, and
#    `node.exe` named absolutely because Chrome's PATH has no node.
$launcherBody = @"
@echo off
chcp 65001 >nul
"$($node.Source)" "$DaemonEntry" %*
"@

if ($DryRun) {
    Write-Step ""
    Write-Step 'Would write:'
    Write-Step "  $LauncherPath"
    Write-Step "  $ManifestPath"
    Write-Step 'Would register, in each browser:'
    foreach ($base in $RegistryBases) {
        Write-Step "  $(Join-Path $base $HostName)"
    }
    exit 0
}

New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
Set-Content -Path $LauncherPath -Value $launcherBody -Encoding ASCII
Write-Step "wrote $LauncherPath"

# 3 and 4. The manifest, and its location in the registry.
#
# The manifest is produced by the same Node module the macOS and Linux installers use,
# so the allowed_origins and the extension id cannot differ between platforms.
$plan = & $node.Source (Join-Path $Root 'extension\src\install-host.mjs') `
    "--print-windows-plan=$(@{ extensionPath = (Join-Path $Root 'extension'); manifestPath = $ManifestPath; hostPath = $LauncherPath } | ConvertTo-Json -Compress)"

if ($LASTEXITCODE -ne 0) {
    Write-Error 'Could not build the host manifest.'
    exit 1
}

$parsed = $plan | ConvertFrom-Json
$parsed.manifest | ConvertTo-Json -Depth 5 | Set-Content -Path $ManifestPath -Encoding UTF8
Write-Step "wrote $ManifestPath"

foreach ($registration in $parsed.registrations) {
    $key = Join-Path ($registration.key -replace '^HKEY_CURRENT_USER', 'HKCU:') $registration.valueName
    New-Item -Path $key -Force | Out-Null
    # `reg add` rather than Set-ItemProperty: it writes REG_SZ explicitly, and a
    # REG_EXPAND_SZ value with a path containing % would be expanded by Chrome and
    # then not found.
    & reg add ($registration.key + '\' + $registration.valueName) /ve /t REG_SZ /d $registration.data /f | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Could not register $($registration.browser)."
        exit 1
    }
    Write-Step "registered $($registration.browser)"
}

Write-Step ''
Write-Step 'Next:'
Write-Step '  1. Restart Chrome so it re-reads the registry.'
Write-Step '  2. Start the daemon once, or let the extension start it:'
Write-Step "       node `"$Root\daemon\mcp\server.mjs`" --serve"
Write-Step '  3. Open the side panel. It changes from "No agent connected" to'
Write-Step '     "Agent connected" on its own; press Check again if it does not.'
