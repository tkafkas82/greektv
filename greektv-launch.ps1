# Starts the Greek TV & Radio server headless and opens it in the browser.
# Runs from the Windows Startup folder at login, so the site is up before you
# open it. If the port is already serving (you ran start.bat by hand), it just
# opens the browser and leaves the existing server alone.

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$port = 3000

# Load .env.local (PORT, STREAM_PROXY_SECRET, ...) the same way start.bat does.
if (Test-Path (Join-Path $root ".env.local")) {
  Get-Content (Join-Path $root ".env.local") | ForEach-Object {
    $line = $_.Trim()
    if ($line -and $line -notmatch "^#" -and $line -match "^([A-Za-z_][A-Za-z0-9_]*)=(.*)$") {
      $key = $Matches[1]
      $val = $Matches[2]
      if ($val -match '^"(.*)"$') { $val = $Matches[1] }
      if ($key -eq "PORT" -and $val) { $port = [int]$val }
      Set-Item -Path "env:$key" -Value $val
    }
  }
}

$portOpen = {
  param($p)
  try {
    $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
    return $null -ne $c
  } catch { return $false }
}

# Already running (e.g. start.bat by hand) - just open the page.
if (& $portOpen $port) {
  Start-Process "http://localhost:$port"
  exit 0
}

# Start the server, detached, so this script can exit and the server keeps going.
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Write-Error "Node.js not found on PATH; install it from https://nodejs.org"
  exit 1
}

$log = Join-Path $root "greektv-server.log"
$proc = Start-Process -FilePath $node -ArgumentList "server.mjs" `
  -WorkingDirectory $root -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput $log -RedirectStandardError "$log.err"

# Wait for the server to answer, then open the browser.
$opened = $false
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 500
  if ($proc.HasExited) { break }
  if (& $portOpen $port) {
    Start-Process "http://localhost:$port"
    $opened = $true
    break
  }
}

if (-not $opened) {
  Write-Error "Server did not come up on port $port. See $log and $log.err"
}
