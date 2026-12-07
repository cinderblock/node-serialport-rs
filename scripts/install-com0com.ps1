# Copyright 2026 DragonWork
# SPDX-License-Identifier: Apache-2.0

# Installs a com0com virtual null-modem pair, so real-port tests can run without hardware:
# bytes written to one port arrive on the other, with modem lines crossed like a cable.
#
# Needs an elevated shell, and a machine that loads com0com's 2011 signed driver: test-signing on
# or Secure Boot off, as on GitHub's Windows runners. Most desktops with Secure Boot won't load it.
#
#   pwsh scripts/install-com0com.ps1 -Port COM10 -Peer COM11
#   pwsh scripts/install-com0com.ps1 -Port COM12 -Peer COM13   # a second, independent pair
param(
  [string]$Port = 'COM10',
  [string]$Peer = 'COM11',
  [string]$WorkDir = $(if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() })
)
$ErrorActionPreference = 'Stop'

if ([System.IO.Ports.SerialPort]::GetPortNames() -contains $Port) { return }

# com0com 2.2.2.0, the signed x64 build from the project's own SourceForge page
$zip = Join-Path $WorkDir 'com0com.zip'
$dir = Join-Path $WorkDir 'com0com'
# A second pair reuses the driver and setupc.exe the first one installed
if (-not (Test-Path (Join-Path $dir 'setupc.exe'))) {
  Invoke-WebRequest 'https://downloads.sourceforge.net/project/com0com/com0com/2.2.2.0/com0com-2.2.2.0-x64-fre-signed.zip' -OutFile $zip -UserAgent 'curl/8'
  $hash = (Get-FileHash $zip -Algorithm SHA256).Hash
  if ($hash -ne '3BC7313E8577774CE78CFF4D1C816FAF96CFA48C485BBCC5527D4569F7D5E373') { throw "com0com.zip has an unexpected SHA-256: $hash" }
  Expand-Archive $zip -DestinationPath $WorkDir -Force
  # The installer is an NSIS archive; setupc.exe installs the driver without any UI
  7z x -y "-o$dir" (Join-Path $WorkDir 'com0com-2.2.2.0-x64-fre-signed\setup.exe') | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "7z failed ($LASTEXITCODE)" }

  # Trust the driver's signer up front, or Windows asks in a dialog
  $cert = (Get-AuthenticodeSignature (Join-Path $dir 'com0com.cat')).SignerCertificate
  foreach ($storeName in 'TrustedPublisher', 'Root') {
    $store = [System.Security.Cryptography.X509Certificates.X509Store]::new($storeName, 'LocalMachine')
    $store.Open('ReadWrite'); $store.Add($cert); $store.Close()
  }
}

Push-Location $dir
try {
  & .\setupc.exe --silent install "PortName=$Port" "PortName=$Peer"
  if ($LASTEXITCODE -ne 0) { throw "setupc failed ($LASTEXITCODE)" }
} finally { Pop-Location }
for ($i = 0; $i -lt 50 -and -not ([System.IO.Ports.SerialPort]::GetPortNames() -contains $Port); $i++) { Start-Sleep -Milliseconds 100 }
if (-not ([System.IO.Ports.SerialPort]::GetPortNames() -contains $Port)) { throw "$Port did not appear after installing com0com" }
"com0com pair installed: $Port <-> $Peer"
