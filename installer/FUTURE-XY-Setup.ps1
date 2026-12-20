#requires -Version 5.1
<#
.SYNOPSIS
  FUTURE XY Download Engine - Windows setup, update and uninstall.

.DESCRIPTION
  Installs the optional local helper that FUTURE XY uses for YouTube and other
  platform downloads. It checks Windows, Node.js, yt-dlp, ffmpeg and ffprobe,
  installs missing components from official sources with checksum verification,
  copies the native messaging host, writes its manifest and registers it for
  installed Chromium browsers (current user). It then verifies the engine and
  prints an installation report.

  The extension itself never runs this script. The user starts it separately.

.PARAMETER Action
  install (default) or uninstall.

.PARAMETER ExtensionId
  One or more extension IDs for allowed_origins, comma separated. Use the Chrome
  Web Store id for store installs. An unpacked development id can be added too.

.PARAMETER Yes
  Answer yes to confirmation prompts (for scripted runs).

.PARAMETER Silent
  No prompts and no keyboard input. Implies -Yes.

.PARAMETER DryRun
  Only detect and show the plan. Changes nothing.

.PARAMETER RemoveData
  With uninstall: also delete %APPDATA%\FUTURE XY Download Engine (jobs, log,
  config). Downloaded media files are never deleted.

.EXAMPLE
  FUTURE-XY-Setup.cmd -ExtensionId abcdefghijklmnopabcdefghijklmnop
#>
[CmdletBinding()]
param(
  [ValidateSet('install', 'uninstall')]
  [string]$Action = 'install',
  [string]$ExtensionId = '',
  [string]$InstallRoot = '',
  [string]$DataRoot = '',
  [string]$PayloadDir = '',
  [string]$NodePath = '',
  [switch]$Yes,
  [switch]$Silent,
  [switch]$DryRun,
  [switch]$ForceDeps,
  [switch]$SkipDeps,
  [switch]$NoRegistry,
  [switch]$NoElevate,
  [switch]$RemoveData
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch { }

$script:HostName = 'com.futurexy.downloader'
$script:PayloadFiles = @('fxy-engine.mjs', 'fxy-worker.mjs', 'host-setup.mjs', 'extension-id.mjs', 'verify-engine.mjs', 'README.md')
$script:NodeDistBase = 'https://nodejs.org/dist/latest-v22.x'
$script:YtDlpLatestApi = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest'
$script:FfmpegZipUrl = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
$script:Report = New-Object System.Collections.ArrayList
$script:Changed = $false

function Initialize-Paths {
  if (-not $InstallRoot) {
    $InstallRoot = Join-Path $env:LOCALAPPDATA 'FUTURE XY\Download Engine'
  }
  if (-not $DataRoot) {
    $DataRoot = Join-Path $env:APPDATA 'FUTURE XY Download Engine'
  }
  $script:InstallRoot = [IO.Path]::GetFullPath($InstallRoot)
  $script:DataRoot = [IO.Path]::GetFullPath($DataRoot)
  if (-not $PayloadDir) {
    $candidates = @(
      (Join-Path $PSScriptRoot '..\native'),
      (Join-Path $PSScriptRoot 'native')
    )
    foreach ($candidate in $candidates) {
      if (Test-Path -LiteralPath (Join-Path $candidate 'fxy-engine.mjs')) {
        $PayloadDir = $candidate
        break
      }
    }
  }
  if ($PayloadDir) {
    $script:PayloadDir = [IO.Path]::GetFullPath($PayloadDir)
  } else {
    $script:PayloadDir = ''
  }
  $script:TempDir = Join-Path $env:TEMP ("fxy-setup-" + [Guid]::NewGuid().ToString('N'))
}

function Write-Head([string]$Text) {
  Write-Host ''
  Write-Host "  $Text"
}

function Write-Step([string]$Label, [string]$State, [string]$Detail = '') {
  $suffix = if ($Detail) { " - $Detail" } else { '' }
  Write-Host ("[{0}] {1}{2}" -f $State, $Label, $suffix)
}

function Add-Report([string]$Line) {
  [void]$script:Report.Add($Line)
}

function Test-Admin {
  try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Confirm-Step([string]$Question) {
  if ($Yes -or $Silent) { return $true }
  $answer = Read-Host "$Question [y/N]"
  return ($answer -match '^(y|yes)$')
}

function Get-RemoteText([string]$Url, [int]$TimeoutSec = 45) {
  try {
    $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec -Headers @{ 'User-Agent' = 'FUTURE-XY-Installer' }
    if ($response.Content -is [byte[]]) {
      return [Text.Encoding]::UTF8.GetString($response.Content)
    }
    return [string]$response.Content
  } catch {
    throw "Network unavailable or the server could not be reached ($Url). Check the internet connection and run the installer again. Details: $($_.Exception.Message)"
  }
}

function Save-RemoteFile([string]$Url, [string]$Destination, [int]$TimeoutSec = 600) {
  try {
    Invoke-WebRequest -Uri $Url -OutFile $Destination -UseBasicParsing -TimeoutSec $TimeoutSec -Headers @{ 'User-Agent' = 'FUTURE-XY-Installer' }
  } catch {
    throw "Download failed ($Url). Check the internet connection and try again. Details: $($_.Exception.Message)"
  }
}

function Get-Sha256([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-ExpectedHash([string]$Text, [string]$FileName) {
  foreach ($line in ($Text -split "`r?`n")) {
    $trim = $line.Trim()
    if (-not $trim) { continue }
    $parts = $trim -split '\s+'
    if ($parts.Count -ge 2) {
      $name = $parts[1].TrimStart('*')
      if (-not $FileName -or $name -ieq $FileName) { return $parts[0].ToLowerInvariant() }
    } elseif ($parts.Count -eq 1 -and $parts[0] -match '^[0-9a-fA-F]{64}$') {
      return $parts[0].ToLowerInvariant()
    }
  }
  return ''
}

function Assert-Checksum([string]$Path, [string]$Expected, [string]$Label) {
  if (-not $Expected -or $Expected -notmatch '^[0-9a-f]{64}$') {
    throw "No official SHA-256 checksum was found for $Label. The download was stopped and nothing was installed."
  }
  $actual = Get-Sha256 $Path
  if ($actual -ne $Expected.ToLowerInvariant()) {
    Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    throw "Checksum verification failed for $Label. The downloaded file does not match the official checksum. Nothing was installed from it."
  }
}

function Find-CommandPath([string]$Name) {
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  return ''
}

function Get-FirstLine([string]$Exe, [string[]]$Arguments) {
  if (-not $Exe -or -not (Test-Path -LiteralPath $Exe)) { return '' }
  try {
    $output = & $Exe @Arguments 2>&1 | Out-String
    $line = ($output -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
    if ($line) { return ([string]$line).Trim() }
  } catch { }
  return ''
}

function Get-NodeVersion([string]$Exe) {
  if (-not $Exe -or -not (Test-Path -LiteralPath $Exe)) { return '' }
  try {
    $value = & $Exe -p "process.versions.node" 2>$null | Select-Object -First 1
    if ($value) { return ([string]$value).Trim() }
  } catch { }
  return ''
}

function Test-NodeSupported([string]$Version) {
  if (-not $Version) { return $false }
  $major = 0
  if ([int]::TryParse(($Version -split '\.')[0], [ref]$major)) {
    return ($major -ge 18)
  }
  return $false
}

function Get-YtDlpVersion([string]$Exe) {
  $line = Get-FirstLine $Exe @('--version')
  if ($line -match '^(\d{4}\.\d{2}\.\d{2})') { return $Matches[1] }
  return $line
}

function Get-FfmpegVersion([string]$Exe) {
  $line = Get-FirstLine $Exe @('-version')
  if ($line -match 'ffmpeg version\s+(\S+)') { return $Matches[1] }
  return $line
}

function Get-FfprobeVersion([string]$Exe) {
  $line = Get-FirstLine $Exe @('-version')
  if ($line -match 'ffprobe version\s+(\S+)') { return $Matches[1] }
  return $line
}

function Get-BrowserTargets {
  $pf = $env:ProgramFiles
  $pf86 = ${env:ProgramFiles(x86)}
  $local = $env:LOCALAPPDATA
  return @(
    @{ Name = 'Google Chrome'; Key = 'Google\Chrome'; Paths = @("$pf\Google\Chrome\Application\chrome.exe", "$pf86\Google\Chrome\Application\chrome.exe", "$local\Google\Chrome\Application\chrome.exe") },
    @{ Name = 'Google Chrome Beta'; Key = 'Google\Chrome Beta'; Paths = @("$pf\Google\Chrome Beta\Application\chrome.exe", "$pf86\Google\Chrome Beta\Application\chrome.exe", "$local\Google\Chrome Beta\Application\chrome.exe") },
    @{ Name = 'Google Chrome Dev'; Key = 'Google\Chrome Dev'; Paths = @("$pf\Google\Chrome Dev\Application\chrome.exe", "$pf86\Google\Chrome Dev\Application\chrome.exe", "$local\Google\Chrome Dev\Application\chrome.exe") },
    @{ Name = 'Google Chrome Canary'; Key = 'Google\Chrome SxS'; Paths = @("$local\Google\Chrome SxS\Application\chrome.exe") },
    @{ Name = 'Microsoft Edge'; Key = 'Microsoft\Edge'; Paths = @("$pf86\Microsoft\Edge\Application\msedge.exe", "$pf\Microsoft\Edge\Application\msedge.exe") },
    @{ Name = 'Microsoft Edge Beta'; Key = 'Microsoft\Edge Beta'; Paths = @("$pf86\Microsoft\Edge Beta\Application\msedge.exe", "$pf\Microsoft\Edge Beta\Application\msedge.exe") },
    @{ Name = 'Microsoft Edge Dev'; Key = 'Microsoft\Edge Dev'; Paths = @("$pf86\Microsoft\Edge Dev\Application\msedge.exe", "$pf\Microsoft\Edge Dev\Application\msedge.exe") },
    @{ Name = 'Brave'; Key = 'BraveSoftware\Brave-Browser'; Paths = @("$pf\BraveSoftware\Brave-Browser\Application\brave.exe", "$pf86\BraveSoftware\Brave-Browser\Application\brave.exe", "$local\BraveSoftware\Brave-Browser\Application\brave.exe") },
    @{ Name = 'Chromium'; Key = 'Chromium'; Paths = @("$local\Chromium\Application\chrome.exe") }
  )
}

function Test-BrowserPresent($Target) {
  foreach ($path in $Target.Paths) {
    if ($path -and (Test-Path -LiteralPath $path)) { return $true }
  }
  if (Test-Path -LiteralPath ("HKCU:\Software\" + $Target.Key)) { return $true }
  if (Test-Path -LiteralPath ("HKLM:\SOFTWARE\" + $Target.Key)) { return $true }
  return $false
}

function Get-RegistryPath([string]$Key) {
  return "HKCU:\Software\$Key\NativeMessagingHosts\$script:HostName"
}

function Set-HostRegistry([string]$Key, [string]$ManifestPath) {
  $path = Get-RegistryPath $Key
  New-Item -Path $path -Force | Out-Null
  Set-ItemProperty -Path $path -Name '(default)' -Value $ManifestPath
}

function Get-HostRegistry([string]$Key) {
  $path = Get-RegistryPath $Key
  if (-not (Test-Path -LiteralPath $path)) { return '' }
  try {
    $item = Get-ItemProperty -LiteralPath $path
    return [string]$item.'(default)'
  } catch {
    return ''
  }
}

function Get-ExtensionIds([string]$CliValue) {
  $raw = $CliValue
  if (-not $raw) {
    $configPath = Join-Path $PSScriptRoot 'installer-config.json'
    if (Test-Path -LiteralPath $configPath) {
      try {
        $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
      } catch {
        throw "installer-config.json is not valid JSON: $($_.Exception.Message)"
      }
      if ($config.extensionId) {
        if ($config.extensionId -is [array]) {
          $raw = ($config.extensionId -join ',')
        } else {
          $raw = [string]$config.extensionId
        }
      }
    }
  }
  if (-not $raw -and -not ($Yes -or $Silent) -and -not $DryRun) {
    Write-Host ''
    Write-Host 'An extension ID is needed for allowed_origins.'
    Write-Host 'Use the Chrome Web Store id for a store install.'
    Write-Host 'For development, use the unpacked id from chrome://extensions.'
    $raw = Read-Host 'Extension ID (leave empty to cancel)'
  }
  $ids = @()
  foreach ($part in ($raw -split '[\s,;]+')) {
    $value = $part.Trim()
    if (-not $value) { continue }
    $value = ($value -replace '^chrome-extension://', '' -replace '/+$', '')
    if ($value -notmatch '^[a-p]{32}$') {
      throw "Extension ID '$value' is not valid. Each ID must be 32 letters from a to p. The installer never guesses or invents a store ID."
    }
    if ($ids -notcontains $value) { $ids += $value }
  }
  if (-not $ids.Count) {
    throw 'No extension ID was given. Pass -ExtensionId <id> or set extensionId in installer-config.json.'
  }
  return $ids
}

function Resolve-PayloadDir {
  if (-not $script:PayloadDir) {
    throw 'The native engine files were not found. Keep the installer folder next to the native folder (or pass -PayloadDir).'
  }
  $missing = @()
  foreach ($file in $script:PayloadFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $script:PayloadDir $file))) { $missing += $file }
  }
  if ($missing.Count) {
    throw ("The installer payload is incomplete. Missing in ${script:PayloadDir}: " + ($missing -join ', '))
  }
}

function Test-SafeRemovalPath([string]$Path, [string]$Label) {
  $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
  if (-not $full -or $full -match '^[A-Za-z]:\\?$') {
    throw "Refusing to remove an unsafe $Label path: $Path"
  }
  $protected = @($env:USERPROFILE, $env:LOCALAPPDATA, $env:APPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:WINDIR, $env:TEMP, $env:SystemRoot)
  foreach ($entry in $protected) {
    if ($entry -and ($full -ieq ([IO.Path]::GetFullPath($entry).TrimEnd('\')))) {
      throw "Refusing to remove protected folder: $full"
    }
  }
  $tempFull = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')
  $inTemp = $full.StartsWith($tempFull + '\', [StringComparison]::OrdinalIgnoreCase)
  if (-not $inTemp -and $full -notmatch 'FUTURE XY') {
    throw "Refusing to remove $Label outside the FUTURE XY folder: $full"
  }
}

function Get-DetectedBrowsers {
  $list = @()
  foreach ($target in (Get-BrowserTargets)) {
    if (Test-BrowserPresent $target) { $list += $target }
  }
  return $list
}

function Test-WindowsCompatibility {
  $os = [Environment]::OSVersion.Version
  $is64 = [Environment]::Is64BitOperatingSystem
  $arch = $env:PROCESSOR_ARCHITECTURE
  if (-not $is64) {
    throw "FUTURE XY needs 64-bit Windows. Detected architecture: $arch."
  }
  if ($os.Major -lt 10) {
    throw "FUTURE XY needs Windows 10 or newer. Detected version: $($os.Major).$($os.Minor)."
  }
  return "Windows $($os.Major).$($os.Minor) build $($os.Build) ($arch)"
}

function Invoke-ElevatedInstall {
  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Action', 'install', '-InstallRoot', "`"$script:InstallRoot`"", '-DataRoot', "`"$script:DataRoot`"", '-Yes')
  if ($ExtensionId) { $arguments += @('-ExtensionId', "`"$ExtensionId`"") }
  if ($PayloadDir) { $arguments += @('-PayloadDir', "`"$script:PayloadDir`"") }
  if ($Silent) { $arguments += '-Silent' }
  if ($ForceDeps) { $arguments += '-ForceDeps' }
  if ($SkipDeps) { $arguments += '-SkipDeps' }
  if ($NoRegistry) { $arguments += '-NoRegistry' }
  if ($NoElevate) { $arguments += '-NoElevate' }
  try {
    $process = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $arguments -Wait -PassThru
    return $process.ExitCode
  } catch {
    throw "Administrator permission was declined or could not be requested. Node.js is required. Right-click FUTURE-XY-Setup.cmd, choose Run as administrator, and try again."
  }
}

function Ensure-Node {
  $existing = ''
  if ($NodePath -and (Test-Path -LiteralPath $NodePath)) {
    $existing = (Resolve-Path -LiteralPath $NodePath).Path
  }
  if (-not $existing) { $existing = Find-CommandPath 'node.exe' }
  if (-not $existing) {
    foreach ($candidate in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
      if ($candidate -and (Test-Path -LiteralPath $candidate)) { $existing = $candidate; break }
    }
  }
  $version = Get-NodeVersion $existing
  if (Test-NodeSupported $version) {
    return @{ Path = $existing; Version = $version; Action = 'kept' }
  }
  if ($SkipDeps) {
    throw 'Node.js 18 or newer is required but was not found. Install Node.js 18+ from https://nodejs.org/ and run the installer again.'
  }
  if (-not (Test-Admin)) {
    if ($NoElevate -or $Silent) {
      throw 'Installing Node.js needs administrator rights because no supported Node.js was found. Right-click FUTURE-XY-Setup.cmd, choose Run as administrator, and run it again.'
    }
    if (-not (Confirm-Step 'Node.js is missing or older than 18. Installing it needs administrator rights. Continue and show the Windows permission prompt?')) {
      throw 'Installation stopped: Node.js 18 or newer is required.'
    }
    $code = Invoke-ElevatedInstall
    exit $code
  }

  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $sums = Get-RemoteText "$($script:NodeDistBase)/SHASUMS256.txt"
  $fileName = ''
  foreach ($line in ($sums -split "`r?`n")) {
    if ($line -match "node-v[0-9.]+-$arch\.msi$") {
      $fileName = ($line -split '\s+')[1].Trim()
      break
    }
  }
  if (-not $fileName) { throw 'The official Node.js download list did not contain a Windows MSI installer.' }
  $msi = Join-Path $script:TempDir $fileName
  Write-Host "Downloading official Node.js installer ($fileName) from nodejs.org ..."
  Save-RemoteFile "$($script:NodeDistBase)/$fileName" $msi 600
  Assert-Checksum $msi (Get-ExpectedHash $sums $fileName) 'Node.js installer'
  Write-Host 'Installing Node.js (this can take a minute) ...'
  $process = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart') -Wait -PassThru
  if ($process.ExitCode -ne 0 -and $process.ExitCode -ne 3010) {
    throw "The Node.js installer failed with exit code $($process.ExitCode). Restart Windows and run the installer again."
  }
  $installed = Join-Path $env:ProgramFiles 'nodejs\node.exe'
  $newVersion = Get-NodeVersion $installed
  if (-not (Test-NodeSupported $newVersion)) {
    throw "Node.js was installed but was not found at $installed. Restart Windows or open a new terminal and run the installer again."
  }
  return @{ Path = $installed; Version = $newVersion; Action = 'installed' }
}

function Ensure-YtDlp {
  $binDir = Join-Path $script:InstallRoot 'bin'
  $managed = Join-Path $binDir 'yt-dlp.exe'
  $pathYt = Find-CommandPath 'yt-dlp'
  $managedVersion = if (Test-Path -LiteralPath $managed) { Get-YtDlpVersion $managed } else { '' }
  $pathVersion = if ($pathYt) { Get-YtDlpVersion $pathYt } else { '' }

  if ($SkipDeps) {
    if ($managedVersion) { return @{ Path = $managed; Version = $managedVersion; Action = 'kept' } }
    if ($pathVersion) { return @{ Path = $pathYt; Version = $pathVersion; Action = 'kept' } }
    throw 'yt-dlp is missing. Run the installer without -SkipDeps or install yt-dlp first.'
  }

  $latest = ''
  try {
    $json = Get-RemoteText $script:YtDlpLatestApi
    $tag = ($json | ConvertFrom-Json).tag_name
    if ($tag) { $latest = ([string]$tag).TrimStart('v') }
  } catch { }

  if ($managedVersion -and $latest -and ($managedVersion -eq $latest) -and -not $ForceDeps) {
    return @{ Path = $managed; Version = $managedVersion; Action = 'kept' }
  }
  if (-not $managedVersion -and $pathVersion -and $latest -and ($pathVersion -eq $latest) -and -not $ForceDeps) {
    return @{ Path = $pathYt; Version = $pathVersion; Action = 'kept' }
  }

  $base = if ($latest) { "https://github.com/yt-dlp/yt-dlp/releases/download/v$latest" } else { 'https://github.com/yt-dlp/yt-dlp/releases/latest/download' }
  Write-Host 'Downloading official yt-dlp from GitHub releases ...'
  $sums = Get-RemoteText "$base/SHA2-256SUMS"
  $hash = Get-ExpectedHash $sums 'yt-dlp.exe'
  if (-not $hash) { throw 'The official yt-dlp checksum list did not contain yt-dlp.exe. Nothing was installed.' }
  $temp = Join-Path $script:TempDir 'yt-dlp.exe'
  Save-RemoteFile "$base/yt-dlp.exe" $temp 300
  Assert-Checksum $temp $hash 'yt-dlp.exe'
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null
  try {
    Copy-Item -LiteralPath $temp -Destination $managed -Force
  } catch {
    throw "Could not replace yt-dlp.exe in $binDir. Close Chrome, finish or cancel running downloads, then run the installer again. Details: $($_.Exception.Message)"
  }
  $newVersion = Get-YtDlpVersion $managed
  if (-not $newVersion) { throw 'yt-dlp was downloaded but could not run. Run the installer again.' }
  $action = if ($managedVersion -and ($managedVersion -ne $newVersion)) { 'updated' } else { 'installed' }
  return @{ Path = $managed; Version = $newVersion; Action = $action }
}

function Read-InstallerState {
  $path = Join-Path $script:InstallRoot 'installer-state.json'
  if (Test-Path -LiteralPath $path) {
    try { return (Get-Content -LiteralPath $path -Raw | ConvertFrom-Json) } catch { }
  }
  return $null
}

function Write-InstallerState([hashtable]$Values) {
  $path = Join-Path $script:InstallRoot 'installer-state.json'
  $state = @{}
  $existing = Read-InstallerState
  if ($existing) {
    foreach ($property in $existing.PSObject.Properties) { $state[$property.Name] = $property.Value }
  }
  foreach ($key in $Values.Keys) { $state[$key] = $Values[$key] }
  New-Item -ItemType Directory -Force -Path $script:InstallRoot | Out-Null
  $state | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $path -Encoding UTF8
}

function Ensure-Ffmpeg {
  $binDir = Join-Path $script:InstallRoot 'bin'
  $managedFf = Join-Path $binDir 'ffmpeg.exe'
  $managedFp = Join-Path $binDir 'ffprobe.exe'
  $pathFf = Find-CommandPath 'ffmpeg'
  $pathFp = Find-CommandPath 'ffprobe'
  $hasManaged = (Test-Path -LiteralPath $managedFf) -and (Test-Path -LiteralPath $managedFp)

  if ($SkipDeps) {
    if ($hasManaged) {
      return @{ Ffmpeg = $managedFf; Ffprobe = $managedFp; Version = (Get-FfmpegVersion $managedFf); Action = 'kept' }
    }
    if ($pathFf -and $pathFp) {
      return @{ Ffmpeg = $pathFf; Ffprobe = $pathFp; Version = (Get-FfmpegVersion $pathFf); Action = 'kept' }
    }
    throw 'FFmpeg and FFprobe are missing. Run the installer without -SkipDeps or install FFmpeg first.'
  }

  if ($hasManaged -and -not $ForceDeps) {
    $remoteHash = ''
    try {
      $sumText = Get-RemoteText "$($script:FfmpegZipUrl).sha256"
      $remoteHash = Get-ExpectedHash $sumText 'ffmpeg-release-essentials.zip'
    } catch {
      $remoteHash = ''
    }
    if ($remoteHash) {
      $state = Read-InstallerState
      if ($state -and $state.ffmpegZipSha -and ([string]$state.ffmpegZipSha -eq $remoteHash)) {
        return @{ Ffmpeg = $managedFf; Ffprobe = $managedFp; Version = (Get-FfmpegVersion $managedFf); Action = 'kept' }
      }
    } elseif (-not $ForceDeps) {
      # Offline check with an existing installation: keep working copy.
      return @{ Ffmpeg = $managedFf; Ffprobe = $managedFp; Version = (Get-FfmpegVersion $managedFf); Action = 'kept' }
    }
  }

  if (-not $hasManaged -and $pathFf -and $pathFp -and -not $ForceDeps) {
    $ffVersion = Get-FfmpegVersion $pathFf
    $fpVersion = Get-FfprobeVersion $pathFp
    if ($ffVersion -and $fpVersion) {
      return @{ Ffmpeg = $pathFf; Ffprobe = $pathFp; Version = $ffVersion; Action = 'kept' }
    }
  }

  Write-Host 'Downloading official FFmpeg essentials build from gyan.dev (FFmpeg project partner build) ...'
  $sumText = Get-RemoteText "$($script:FfmpegZipUrl).sha256"
  $hash = Get-ExpectedHash $sumText 'ffmpeg-release-essentials.zip'
  if (-not $hash) { throw 'The official FFmpeg checksum file did not contain a SHA-256 hash. Nothing was installed.' }
  $zip = Join-Path $script:TempDir 'ffmpeg-release-essentials.zip'
  Save-RemoteFile $script:FfmpegZipUrl $zip 900
  Assert-Checksum $zip $hash 'FFmpeg archive'
  $extract = Join-Path $script:TempDir 'ffmpeg-extract'
  Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
  $foundFf = Get-ChildItem -LiteralPath $extract -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
  $foundFp = Get-ChildItem -LiteralPath $extract -Recurse -Filter 'ffprobe.exe' | Select-Object -First 1
  if (-not $foundFf -or -not $foundFp) {
    throw 'The FFmpeg archive did not contain ffmpeg.exe and ffprobe.exe. Nothing was installed.'
  }
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null
  try {
    Copy-Item -LiteralPath $foundFf.FullName -Destination $managedFf -Force
    Copy-Item -LiteralPath $foundFp.FullName -Destination $managedFp -Force
  } catch {
    throw "Could not replace FFmpeg files in $binDir. Close Chrome, finish or cancel running downloads, then run the installer again. Details: $($_.Exception.Message)"
  }
  Write-InstallerState @{ ffmpegZipSha = $hash }
  return @{ Ffmpeg = $managedFf; Ffprobe = $managedFp; Version = (Get-FfmpegVersion $managedFf); Action = 'installed' }
}

function Copy-Payload {
  New-Item -ItemType Directory -Force -Path $script:InstallRoot | Out-Null
  foreach ($file in $script:PayloadFiles) {
    $source = Join-Path $script:PayloadDir $file
    $target = Join-Path $script:InstallRoot $file
    try {
      Copy-Item -LiteralPath $source -Destination $target -Force
    } catch {
      throw "Could not copy $file to $($script:InstallRoot). Close Chrome and running downloads, then try again. Details: $($_.Exception.Message)"
    }
  }
  # Local uninstaller for this installation (removes only FUTURE XY files).
  $setupCopy = Join-Path $script:InstallRoot 'FUTURE-XY-Setup.ps1'
  Copy-Item -LiteralPath $PSCommandPath -Destination $setupCopy -Force
  $uninstallCmd = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0FUTURE-XY-Setup.ps1`" -Action uninstall %*`r`nexit /b %ERRORLEVEL%`r`n"
  Set-Content -LiteralPath (Join-Path $script:InstallRoot 'Uninstall-FUTURE-XY.cmd') -Value $uninstallCmd -Encoding ASCII
}

function Install-HostManifest([string]$NodeExe, [string[]]$Ids, $Browsers, [switch]$Register) {
  $hostSetup = Join-Path $script:InstallRoot 'host-setup.mjs'
  $oldDir = $env:FXY_HOST_DIR
  $oldNode = $env:FXY_NODE_EXE
  $oldId = $env:FXY_EXTENSION_ID
  try {
    $env:FXY_HOST_DIR = $script:InstallRoot
    $env:FXY_NODE_EXE = $NodeExe
    $env:FXY_EXTENSION_ID = ($Ids -join ',')
    $output = & $NodeExe $hostSetup 'install' 2>&1 | Out-String
    $code = $LASTEXITCODE
  } finally {
    $env:FXY_HOST_DIR = $oldDir
    $env:FXY_NODE_EXE = $oldNode
    $env:FXY_EXTENSION_ID = $oldId
  }
  if ($code -ne 0) {
    throw "The native messaging host files could not be written (host-setup exit $code). $($output.Trim())"
  }
  $manifestPath = Join-Path $script:InstallRoot "$($script:HostName).json"
  if (-not (Test-Path -LiteralPath $manifestPath)) {
    throw "The host manifest was not created at $manifestPath."
  }
  $registered = @()
  if ($Register) {
    foreach ($browser in $Browsers) {
      try {
        Set-HostRegistry $browser.Key $manifestPath
        $registered += $browser.Name
      } catch {
        throw "Could not register the host for $($browser.Name). Details: $($_.Exception.Message)"
      }
    }
  }
  return $registered
}

function Test-Installation([string]$NodeExe, [string[]]$Ids, $Browsers, [string[]]$Registered) {
  $checks = @()
  $manifestPath = Join-Path $script:InstallRoot "$($script:HostName).json"
  $launcher = Join-Path $script:InstallRoot 'fxy-engine-host.bat'

  $manifestOk = $false
  $manifestError = ''
  if (Test-Path -LiteralPath $manifestPath) {
    try {
      $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
      $origins = @($manifest.allowed_origins)
      $missing = @()
      foreach ($id in $Ids) {
        if ($origins -notcontains "chrome-extension://$id/") { $missing += $id }
      }
      if ($manifest.name -eq $script:HostName -and $manifest.type -eq 'stdio' -and -not $missing.Count -and (Test-Path -LiteralPath $launcher)) {
        $manifestOk = $true
      } elseif ($missing.Count) {
        $manifestError = "allowed_origins is missing: $($missing -join ', ')"
      } else {
        $manifestError = 'manifest fields are incomplete'
      }
    } catch {
      $manifestError = $_.Exception.Message
    }
  } else {
    $manifestError = 'manifest file is missing'
  }
  $checks += @{ Label = 'Host manifest'; Ok = $manifestOk; Detail = if ($manifestOk) { $manifestPath } else { $manifestError } }

  $launcherOk = $false
  if (Test-Path -LiteralPath $launcher) {
    $launcherText = Get-Content -LiteralPath $launcher -Raw
    $launcherOk = $launcherText -match [Regex]::Escape($NodeExe)
  }
  $checks += @{ Label = 'Host launcher'; Ok = $launcherOk; Detail = if ($launcherOk) { $launcher } else { 'launcher does not point at the installed Node.js' } }

  if (-not $NoRegistry) {
    $registryOk = $true
    $bad = @()
    foreach ($name in $Registered) {
      $target = $Browsers | Where-Object { $_.Name -eq $name } | Select-Object -First 1
      if (-not $target) { continue }
      $value = Get-HostRegistry $target.Key
      if ($value -ine $manifestPath) { $registryOk = $false; $bad += $name }
    }
    $checks += @{ Label = 'Browser registration'; Ok = $registryOk; Detail = if ($registryOk) { ($Registered -join ', ') } else { "wrong or missing for: $($bad -join ', ')" } }
  } else {
    $checks += @{ Label = 'Browser registration'; Ok = $true; Detail = 'skipped (test mode)' }
  }

  # Run the real engine protocol check through the installed files.
  $verify = Join-Path $script:InstallRoot 'verify-engine.mjs'
  $engineOk = $false
  $engineData = $null
  $engineError = ''
  if (Test-Path -LiteralPath $verify) {
    $oldHome = $env:FXY_ENGINE_HOME
    $oldBin = $env:FXY_ENGINE_BIN
    try {
      $env:FXY_ENGINE_HOME = $script:DataRoot
      $env:FXY_ENGINE_BIN = Join-Path $script:InstallRoot 'bin'
      $raw = & $NodeExe $verify --dir $script:InstallRoot 2>$null | Out-String
      $line = ($raw -split "`r?`n" | Where-Object { $_.Trim() -match '^\{' } | Select-Object -Last 1)
      if ($line) {
        $parsed = $line | ConvertFrom-Json
        $engineData = $parsed.data
        if ($parsed.ok) {
          $engineOk = $true
        } else {
          $engineError = [string]$parsed.error
        }
      } else {
        $engineError = 'verification returned no result'
      }
    } catch {
      $engineError = $_.Exception.Message
    } finally {
      $env:FXY_ENGINE_HOME = $oldHome
      $env:FXY_ENGINE_BIN = $oldBin
    }
  } else {
    $engineError = 'verify-engine.mjs is missing'
  }
  $checks += @{ Label = 'Downloader engine ping'; Ok = $engineOk; Detail = if ($engineOk) { "engine $($engineData.version), Node.js $($engineData.node)" } else { $engineError } }

  $components = @('node', 'ytDlp', 'ffmpeg', 'ffprobe')
  $labels = @{ node = 'Node.js'; ytDlp = 'yt-dlp'; ffmpeg = 'FFmpeg'; ffprobe = 'FFprobe' }
  $allReady = $engineOk -and ($engineData.ready -eq $true)
  if ($engineData -and $engineData.components) {
    foreach ($key in $components) {
      $component = $engineData.components.$key
      $ok = [bool]($component -and $component.available)
      $detail = if ($ok) {
        $ver = if ($component.version) { [string]$component.version } else { 'installed' }
        if ($component.path) { "$ver - $($component.path)" } else { $ver }
      } else {
        'missing or not runnable'
      }
      $checks += @{ Label = $labels[$key]; Ok = $ok; Detail = $detail }
      if (-not $ok) { $allReady = $false }
    }
  } else {
    foreach ($key in $components) {
      $checks += @{ Label = $labels[$key]; Ok = $false; Detail = 'engine did not report components' }
    }
    $allReady = $false
  }
  return @{ Checks = $checks; Ready = $allReady; Engine = $engineData }
}

function Invoke-Install {
  Write-Head 'FUTURE XY Downloader Setup'
  Add-Report 'FUTURE XY Downloader Setup report'
  Add-Report ("Time: " + (Get-Date).ToString('s'))

  Write-Step 'Checking Windows compatibility' '..'
  $compat = Test-WindowsCompatibility
  Write-Step 'Windows compatibility' 'OK' $compat
  Add-Report "Windows: $compat"

  Write-Step 'Checking Node.js' '..'
  $node = Ensure-Node
  Write-Step 'Node.js' 'OK' "$($node.Version) - $($node.Path) ($($node.Action))"
  Add-Report "Node.js: $($node.Version) ($($node.Path), $($node.Action))"

  Write-Step 'Checking yt-dlp' '..'
  $ytdlp = Ensure-YtDlp
  Write-Step 'yt-dlp' 'OK' "$($ytdlp.Version) - $($ytdlp.Path) ($($ytdlp.Action))"
  Add-Report "yt-dlp: $($ytdlp.Version) ($($ytdlp.Path), $($ytdlp.Action))"

  Write-Step 'Checking FFmpeg and FFprobe' '..'
  $ffmpeg = Ensure-Ffmpeg
  Write-Step 'FFmpeg' 'OK' "$($ffmpeg.Version) - $($ffmpeg.Ffmpeg) ($($ffmpeg.Action))"
  Add-Report "FFmpeg: $($ffmpeg.Version) ($($ffmpeg.Ffmpeg), $($ffmpeg.Action))"
  Add-Report "FFprobe: $($ffmpeg.Ffprobe)"

  Write-Step 'Installing native messaging host' '..'
  Resolve-PayloadDir
  Copy-Payload
  Write-Step 'Native messaging host files' 'OK' $script:InstallRoot

  Write-Step 'Registering Chrome integration' '..'
  $browsers = @(Get-DetectedBrowsers)
  if (-not $browsers.Count) {
    $browsers = @((Get-BrowserTargets) | Where-Object { $_.Name -eq 'Google Chrome' -or $_.Name -eq 'Microsoft Edge' })
  }
  $registered = @()
  if ($NoRegistry) {
    Write-Step 'Chrome integration' 'SKIP' 'registry writes disabled (test mode)'
  } else {
    $registered = @(Install-HostManifest $node.Path $script:AllowedIds $browsers -Register)
    Write-Step 'Chrome integration' 'OK' ($registered -join ', ')
  }
  if ($NoRegistry) {
    # Still write the manifest and launcher locally.
    [void](Install-HostManifest $node.Path $script:AllowedIds @())
  }
  Add-Report ("Extension IDs: " + ($script:AllowedIds -join ', '))
  Add-Report ("Browsers registered: " + $(if ($registered.Count) { $registered -join ', ' } else { 'none (test mode)' }))

  Write-Step 'Testing downloader engine' '..'
  $result = Test-Installation $node.Path $script:AllowedIds $browsers $registered

  Write-Host ''
  Write-Host '  Installation report'
  Write-Host '  -------------------'
  foreach ($check in $result.Checks) {
    $state = if ($check.Ok) { 'OK  ' } else { 'FAIL' }
    Write-Host ("  [{0}] {1}: {2}" -f $state, $check.Label, $check.Detail)
    Add-Report ("[{0}] {1}: {2}" -f $state, $check.Label, $check.Detail)
  }
  Add-Report ("Install folder: " + $script:InstallRoot)
  Add-Report ("Data folder: " + $script:DataRoot)
  Add-Report 'Downloaded media files are never changed or deleted by the installer.'

  if ($result.Ready) {
    Write-Host ''
    Write-Host '  FUTURE XY is ready!'
    Add-Report 'Result: FUTURE XY is ready!'
    Write-Host '  Next: restart Chrome (or reload FUTURE XY on chrome://extensions).'
    Write-Host '  Open Video Downloader and press Check engine. Status must read: Local engine ready'
    Write-Host ("  Uninstall later with: " + (Join-Path $script:InstallRoot 'Uninstall-FUTURE-XY.cmd'))
    $reportPath = Join-Path $script:InstallRoot 'install-report.txt'
    try { Add-Report 'Result: FUTURE XY is ready!'; Set-Content -LiteralPath $reportPath -Value ($script:Report -join "`r`n") -Encoding UTF8 } catch { }
    return 0
  }

  Write-Host ''
  Write-Host '  Installation finished with problems. FUTURE XY is NOT ready yet.'
  Write-Host '  Reason: one or more checks above show FAIL.'
  Write-Host '  Recovery: read the FAIL line, fix that component, then run this installer again.'
  Write-Host '  If a file is in use, close Chrome and running downloads first.'
  Add-Report 'Result: FAILED - see FAIL lines above.'
  $reportPath = Join-Path $script:InstallRoot 'install-report.txt'
  try { Set-Content -LiteralPath $reportPath -Value ($script:Report -join "`r`n") -Encoding UTF8 } catch { }
  return 3
}

function Invoke-Uninstall {
  Write-Head 'FUTURE XY Download Engine - Uninstall'
  $targets = @(Get-BrowserTargets)
  $removed = @()
  foreach ($target in $targets) {
    $path = Get-RegistryPath $target.Key
    if (Test-Path -LiteralPath $path) {
      if (-not $NoRegistry) {
        try {
          Remove-Item -LiteralPath $path -Recurse -Force
          $removed += $target.Name
        } catch {
          throw "Could not remove the registry entry for $($target.Name). Close the browser and try again. Details: $($_.Exception.Message)"
        }
      }
    }
  }
  if (-not $DryRun) {
    Test-SafeRemovalPath $script:InstallRoot 'install'
    Test-SafeRemovalPath $script:DataRoot 'data'
  }
  if ($DryRun) {
    Write-Host "Registry entries for $($script:HostName) would be removed for: $((($targets | ForEach-Object { $_.Name }) -join ', '))"
    Write-Host "Program folder would be removed: $($script:InstallRoot)"
    if ($RemoveData) { Write-Host "Engine data would be removed: $($script:DataRoot)" } else { Write-Host "Engine data would be kept: $($script:DataRoot)" }
    Write-Host 'Dry run: nothing was changed.'
    return 0
  }
  if (-not (Confirm-Step 'Remove the FUTURE XY Download Engine from this computer?')) {
    Write-Host 'Uninstall cancelled. Nothing was changed.'
    return 2
  }
  $script:Changed = $true
  Write-Host ("Removed registry entries: " + $(if ($removed.Count) { $removed -join ', ' } else { 'none' }))
  if (Test-Path -LiteralPath $script:InstallRoot) {
    try {
      Remove-Item -LiteralPath $script:InstallRoot -Recurse -Force
      Write-Host "Removed program folder: $($script:InstallRoot)"
    } catch {
      throw "Could not remove $($script:InstallRoot). Close Chrome and finish or cancel running downloads, then run uninstall again. Details: $($_.Exception.Message)"
    }
  } else {
    Write-Host "Program folder was already absent: $($script:InstallRoot)"
  }
  if ($RemoveData) {
    if (Test-Path -LiteralPath $script:DataRoot) {
      try {
        Remove-Item -LiteralPath $script:DataRoot -Recurse -Force
        Write-Host "Removed engine data: $($script:DataRoot)"
      } catch {
        throw "Could not remove $($script:DataRoot). Close running downloads and try again. Details: $($_.Exception.Message)"
      }
    } else {
      Write-Host "Engine data folder was already absent: $($script:DataRoot)"
    }
  } else {
    Write-Host "Engine data kept: $($script:DataRoot) (jobs, config and log)"
    Write-Host 'To delete it too, run the uninstaller with --RemoveData.'
  }
  Write-Host 'Downloaded media files were not touched.'
  Write-Host 'FUTURE XY Download Engine was removed.'
  return 0
}

function Invoke-DryRun {
  Write-Head 'FUTURE XY Downloader Setup - dry run'
  $compat = Test-WindowsCompatibility
  Write-Host "  Windows: $compat"
  $nodeExe = ''
  if ($NodePath -and (Test-Path -LiteralPath $NodePath)) { $nodeExe = (Resolve-Path -LiteralPath $NodePath).Path }
  if (-not $nodeExe) { $nodeExe = Find-CommandPath 'node.exe' }
  if (-not $nodeExe) {
    foreach ($candidate in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
      if ($candidate -and (Test-Path -LiteralPath $candidate)) { $nodeExe = $candidate; break }
    }
  }
  $nodeVer = Get-NodeVersion $nodeExe
  Write-Host ("  Node.js: " + $(if (Test-NodeSupported $nodeVer) { "$nodeVer - $nodeExe" } else { 'missing or older than 18 (will be installed)' }))
  $yt = Find-CommandPath 'yt-dlp'
  Write-Host ("  yt-dlp: " + $(if ($yt) { "$(Get-YtDlpVersion $yt) - $yt" } else { 'not on PATH (will be installed)' }))
  $ff = Find-CommandPath 'ffmpeg'
  $fp = Find-CommandPath 'ffprobe'
  Write-Host ("  FFmpeg: " + $(if ($ff -and $fp) { "$(Get-FfmpegVersion $ff) - $ff" } else { 'not on PATH (will be installed)' }))
  $ids = @()
  try {
    $ids = @(Get-ExtensionIds $ExtensionId)
    Write-Host ("  Extension IDs: " + ($ids -join ', '))
  } catch {
    Write-Host ("  Extension IDs: " + $_.Exception.Message)
  }
  $browsers = @(Get-DetectedBrowsers)
  Write-Host ("  Browsers detected: " + $(if ($browsers.Count) { ($browsers | ForEach-Object { $_.Name }) -join ', ' } else { 'none' }))
  Write-Host "  Install folder: $($script:InstallRoot)"
  Write-Host "  Data folder: $($script:DataRoot)"
  Write-Host '  Dry run: nothing was changed.'
  return 0
}

function Invoke-Main {
  Initialize-Paths
  if ($Action -eq 'uninstall') {
    $code = Invoke-Uninstall
    return $code
  }
  if ($DryRun) {
    return (Invoke-DryRun)
  }
  $script:AllowedIds = @(Get-ExtensionIds $ExtensionId)

  # Permission summary before any change is made.
  if (-not ($Yes -or $Silent)) {
    Write-Head 'FUTURE XY Downloader Setup'
    Write-Host "  This setup will install or update these parts for the current user:"
    Write-Host "   - Node.js 18+ (only if missing or too old; needs administrator rights)"
    Write-Host "   - yt-dlp (official GitHub release, SHA-256 verified)"
    Write-Host "   - FFmpeg and FFprobe (official gyan.dev build, SHA-256 verified)"
    Write-Host "   - FUTURE XY native messaging host in: $($script:InstallRoot)"
    Write-Host "   - Registry entries for installed Chromium browsers (HKCU only)"
    Write-Host "   - Extension IDs: $($script:AllowedIds -join ', ')"
    Write-Host '  It does not change other files or registry keys and never deletes downloads.'
    Write-Host '  Downloading files needs an internet connection.'
    if (-not (Confirm-Step 'Continue with installation?')) {
      Write-Host 'Installation cancelled. Nothing was changed.'
      return 2
    }
  }
  $script:Changed = $true
  return (Invoke-Install)
}

$exitCode = 1
try {
  if (-not $Silent -and -not $DryRun) {
    Write-Host ''
    Write-Host '  FUTURE XY Downloader Setup'
    Write-Host '  Press Ctrl+C to cancel at any time.'
  }
  $exitCode = Invoke-Main
} catch {
  $message = $_.Exception.Message
  Write-Host ''
  Write-Host "  [FAIL] $message"
  Write-Host '  Recovery: fix the problem above and run FUTURE-XY-Setup.cmd again.'
  if (-not $DryRun) {
    Write-Host '  If the problem continues, check your internet connection, close Chrome, and make sure you can write to your user profile.'
  }
  $exitCode = 1
} finally {
  if ($script:TempDir -and (Test-Path -LiteralPath $script:TempDir)) {
    try { Remove-Item -LiteralPath $script:TempDir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
  }
}
exit $exitCode
