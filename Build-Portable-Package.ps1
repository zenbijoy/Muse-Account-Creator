$ErrorActionPreference = "Stop"
$appDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$parentDir = Split-Path -Parent $appDir
$stageDir = Join-Path $parentDir "Muse-Account-Creator-Portable"
$zipPath = Join-Path $parentDir "Muse-Account-Creator-Portable.zip"

Write-Host "Building shareable portable PC app package..." -ForegroundColor Cyan

if (Test-Path $stageDir) { Remove-Item $stageDir -Recurse -Force }
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
New-Item -ItemType Directory -Force -Path $stageDir, "$stageDir\runtime", "$stageDir\config\ovpn", "$stageDir\data" | Out-Null

# 1. Copy clean application files (STRICTLY EXCLUDES .env, email.txt, tokens, .ovpn, data/)
$itemsToCopy = @("server.js", "env.js", "package.json", "package-lock.json", ".env.example", "Start-App.bat", "Create-Desktop-Shortcut.ps1", "lib", "public")
foreach ($item in $itemsToCopy) {
  $src = Join-Path $appDir $item
  if (Test-Path $src) {
    Copy-Item $src -Destination (Join-Path $stageDir $item) -Recurse -Force
  }
}

# 2. Bundle node_modules so the recipient needs ZERO npm install!
if (Test-Path (Join-Path $appDir "node_modules")) {
  Write-Host "Bundling node_modules..." -ForegroundColor Gray
  Copy-Item (Join-Path $appDir "node_modules") -Destination (Join-Path $stageDir "node_modules") -Recurse -Force
} else {
  throw "node_modules not found. Run 'npm install' first."
}

# 3. Bundle portable node.exe runtime so the recipient needs ZERO Node.js install!
$nodePath = (Get-Command node -ErrorAction Stop).Source
Write-Host "Bundling portable Node.js runtime from $nodePath..." -ForegroundColor Gray
Copy-Item $nodePath -Destination (Join-Path $stageDir "runtime\node.exe") -Force

# 4. Write clean share guide
@"
Muse Account Creator — Portable Desktop App
===========================================

HOW TO RUN (NO NODE.JS OR NPM INSTALL NEEDED):
1. Extract this entire ZIP folder to your Desktop or Documents.
2. Double-click "Start-App.bat" (or run "Create-Desktop-Shortcut.ps1" for a desktop icon).
3. On first launch, the app opens automatically in a clean desktop window.
4. Fill in your own details inside the app:
   - Settings (.env): Your Gmail, Google OAuth keys (optional), VPN Username & Password
   - VPN (.ovpn): Drop your Surfshark / ProtonVPN / VPNBook .ovpn files
   - Emails Queue: Use the built-in Dot-Trick Generator or paste your emails
   - Card & Invite: Add your invite codes (3-use or 10-use priority preset)

NOTE:
- OpenVPN for Windows is only needed if your region hits the Muse waitlist.
- No personal .env, emails, OAuth tokens, or saved card data are included in this package.
"@ | Set-Content -Path (Join-Path $stageDir "README-FIRST.txt") -Encoding UTF8

# 5. Compress to shareable ZIP (use fast built-in tar.exe if available)
Write-Host "Creating ZIP archive: $zipPath" -ForegroundColor Cyan
if (Get-Command tar.exe -ErrorAction SilentlyContinue) {
  & tar.exe -a -c -f $zipPath -C $stageDir .
} else {
  Compress-Archive -Path "$stageDir\*" -DestinationPath $zipPath -CompressionLevel Optimal -Force
}
$sizeMb = [Math]::Round((Get-Item $zipPath).Length / 1MB, 1)
Write-Host "DONE! Shareable portable app created: $zipPath ($sizeMb MB)" -ForegroundColor Green
