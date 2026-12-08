# Greek TV & Radio - open in an app window (no browser tabs or address bar).
#
# On a new PC, after the main install, run once:
#
#   irm https://raw.githubusercontent.com/tkafkas82/greektv/main/install/greektv-app.ps1 | iex
#
# It saves a copy of itself to %LOCALAPPDATA%\GreekTV and adds a
# "Greek TV (App)" shortcut to the desktop. From then on, that shortcut:
#   1. runs the normal launcher (starts the server if it is not running,
#      updates the app when a newer commit is on GitHub) with --no-browser;
#   2. opens http://localhost:<port> in Chrome's app mode - a standalone
#      window with no tabs and no address bar.

$homeDir = Join-Path $env:LOCALAPPDATA "GreekTV"

# Piped (irm | iex): set up the shortcut, then stop.
if (-not $MyInvocation.MyCommand.Path) {
  $url = "https://raw.githubusercontent.com/tkafkas82/greektv/main/install/greektv-app.ps1"
  $self = Join-Path $homeDir "greektv-app.ps1"
  New-Item -ItemType Directory -Force $homeDir | Out-Null
  Invoke-WebRequest -UseBasicParsing $url -OutFile $self

  $ws = New-Object -ComObject WScript.Shell
  $lnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "Greek TV (App).lnk"
  $sh = $ws.CreateShortcut($lnk)
  $sh.TargetPath = "powershell.exe"
  $sh.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$self`""
  $sh.WorkingDirectory = $homeDir
  $sh.Description = "Open Greek TV and Radio in an app window"
  $sh.Save()
  Write-Host "  'Greek TV (App)' shortcut added to the desktop."
  return
}

# Node: the installer's private copy first, then PATH.
$node = Join-Path $homeDir "node\node.exe"
if (-not (Test-Path $node)) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { Write-Error "Node.js not found - run the main install first."; exit 1 }
  $node = $cmd.Source
}

# Chrome: per-user, then the two Program Files locations.
$chrome = @(
  (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe"),
  "C:\Program Files\Google\Chrome\Application\chrome.exe",
  "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

# The port the launcher chose, so the app window matches it.
$port = 3000
try {
  $s = Get-Content (Join-Path $homeDir "settings.json") -Raw | ConvertFrom-Json
  if ($s.port) { $port = [int]$s.port }
} catch { }

& $node (Join-Path $homeDir "greektv-launcher.mjs") start --no-browser | Out-Null
if ($chrome) {
  Start-Process $chrome -ArgumentList "--app=http://localhost:$port"
} else {
  # No Chrome: the default browser, in a plain tab.
  Start-Process "http://localhost:$port"
}
