<#
  Downloads the Piper voices listed in voice-service\tts\voices.txt.
  Files already present with the right SHA-256 are skipped.

  Usage:
    .\scripts\download-voices.ps1
    .\scripts\download-voices.ps1 -Force   # replace a local file whose hash does not match voices.txt
#>
param(
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
# The progress bar makes Invoke-WebRequest many times slower on Windows PowerShell.
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$RepoRoot = Split-Path -Parent $PSScriptRoot
$TtsDir   = Join-Path (Join-Path $RepoRoot 'voice-service') 'tts'
$ModelDir = Join-Path $TtsDir 'models'
$BaseUrl  = 'https://huggingface.co/rhasspy/piper-voices/resolve'
New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null

function Get-Sha256($Path) {
  (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

$revision = ''
$failed = $false
foreach ($line in Get-Content -LiteralPath (Join-Path $TtsDir 'voices.txt')) {
  $key, $value = $line.Trim() -split '\s+', 2
  if (-not $key -or $key.StartsWith('#')) { continue }
  if ($key -eq 'revision') { $revision = $value; continue }

  $name = Split-Path -Leaf $value
  $target = Join-Path $ModelDir $name
  if (Test-Path -LiteralPath $target) {
    if ((Get-Sha256 $target) -eq $key) {
      Write-Host "[voices] $name is already here"
      continue
    }
    if (-not $Force) {
      Write-Warning "$name does not match voices.txt. Run again with -Force to replace it."
      $failed = $true
      continue
    }
  }

  Write-Host "[voices] downloading $name"
  $part = "$target.part"
  Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/$revision/$value" -OutFile $part
  if ((Get-Sha256 $part) -ne $key) {
    Remove-Item -LiteralPath $part -Force
    Write-Warning "$name failed its SHA-256 check, so it was not installed."
    $failed = $true
    continue
  }
  Move-Item -LiteralPath $part -Destination $target -Force
}

if ($failed) { exit 1 }
exit 0
