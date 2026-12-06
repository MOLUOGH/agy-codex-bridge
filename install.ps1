param(
  [ValidateSet('Install', 'Uninstall', 'Doctor')][string]$Mode = 'Install',
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments
)
$ErrorActionPreference = 'Stop'

$fastCandidates = @()
$nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
if ($nodeCmd) { $fastCandidates += @{ Path = $nodeCmd.Source; Electron = $false } }

$appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE 'AppData\Roaming' }
$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
# Prefer direct Antigravity.exe (UTF-16 CreateProcessW) over agy-node.cmd (cmd.exe batch wrapper)
$fastCandidates += @{ Path = (Join-Path $localAppData 'Programs\antigravity\Antigravity.exe'); Electron = $true }

$agyNodeCmd = Join-Path $appData 'Antigravity\bin\agy-node.cmd'
if (Test-Path -LiteralPath $agyNodeCmd) {
  try {
    $cmdRaw = Get-Content -LiteralPath $agyNodeCmd -Raw -ErrorAction SilentlyContinue
    if ($cmdRaw -match '"([^"\r\n]*Antigravity\.exe)"') {
      $fastCandidates += @{ Path = $Matches[1]; Electron = $true }
    }
  } catch {}
}

function Test-BridgeNodeCandidate($cand) {
  if (-not $cand -or -not $cand.Path) { return $false }
  if (-not (Test-Path -LiteralPath $cand.Path)) { return $false }
  $prevElectron = $env:ELECTRON_RUN_AS_NODE
  $prevNoWarn = $env:NODE_NO_WARNINGS
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    if ($cand.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' }
    $env:NODE_NO_WARNINGS = '1'
    # Pipe output so Windows PowerShell 5.1 attaches stdout/wait handles to GUI-subsystem Electron binaries
    $ver = (& $cand.Path --version 2>$null | ForEach-Object { "$_" }) -join ''
    if ($LASTEXITCODE -eq 0 -and "$ver".Trim() -match '^v(\d+)\.(\d+)\.\d+') {
      $maj = [int]$Matches[1]
      $min = [int]$Matches[2]
      if ($maj -gt 22 -or ($maj -eq 22 -and $min -ge 13)) {
        return $true
      }
    }
  } catch {
    return $false
  } finally {
    $ErrorActionPreference = $prevEap
    if ($null -eq $prevElectron) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    else { $env:ELECTRON_RUN_AS_NODE = $prevElectron }
    if ($null -eq $prevNoWarn) { Remove-Item Env:\NODE_NO_WARNINGS -ErrorAction SilentlyContinue }
    else { $env:NODE_NO_WARNINGS = $prevNoWarn }
  }
  return $false
}

function Get-FallbackAntigravityCandidates {
  $found = @()
  $seen = @{}
  $addExe = {
    param([string]$exePath, [bool]$isElectron = $true)
    if ([string]::IsNullOrWhiteSpace($exePath)) { return }
    $clean = $exePath.Trim().Trim('"')
    if (-not $clean) { return }
    $key = $clean.ToLowerInvariant()
    if (-not $seen.ContainsKey($key)) {
      $seen[$key] = $true
      $script:foundList += @{ Path = $clean; Electron = $isElectron }
    }
  }
  $script:foundList = @()

  # 1. Probe running Antigravity.exe / language_server*.exe processes (supports portable / custom drive installs)
  try {
    $procs = Get-Process -Name 'Antigravity', 'language_server*' -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
      $procPath = $null
      try { $procPath = $p.Path } catch {}
      if (-not $procPath) { continue }
      if ($procPath -match 'Antigravity\.exe$') {
        & $addExe $procPath $true
      } elseif ($procPath -match '[\\/]resources[\\/]bin[\\/]language_server[^\\/]*\.exe$') {
        $binDir = Split-Path -Parent $procPath
        $resDir = if ($binDir) { Split-Path -Parent $binDir } else { $null }
        $appDir = if ($resDir) { Split-Path -Parent $resDir } else { $null }
        if ($appDir) {
          & $addExe (Join-Path $appDir 'Antigravity.exe') $true
        }
      }
    }
  } catch {}

  # 2. Probe Windows Registry Uninstall entries (HKCU / HKLM / WOW6432Node) for custom drive installs (e.g. D:\)
  $regPaths = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  try {
    $entries = Get-ItemProperty -Path $regPaths -ErrorAction SilentlyContinue | Where-Object {
      $_.DisplayName -match 'Antigravity' -or
      $_.DisplayIcon -match 'Antigravity\.exe' -or
      $_.UninstallString -match 'Antigravity'
    }
    foreach ($entry in $entries) {
      foreach ($dirProp in @($entry.InstallLocation, $entry.'Inno Setup: App Path')) {
        if (-not [string]::IsNullOrWhiteSpace($dirProp)) {
          $cleanDir = "$dirProp".Trim().Trim('"').TrimEnd('\', '/')
          if ($cleanDir) { & $addExe (Join-Path $cleanDir 'Antigravity.exe') $true }
        }
      }
      if (-not [string]::IsNullOrWhiteSpace($entry.DisplayIcon)) {
        $iconPath = "$($entry.DisplayIcon)".Trim() -replace ',\s*-?\d+\s*$', ''
        $iconPath = $iconPath.Trim('"')
        if ($iconPath -match 'Antigravity\.exe$') {
          & $addExe $iconPath $true
        } elseif ($iconPath -match '\.exe$') {
          $iconDir = Split-Path -Parent $iconPath
          if ($iconDir) { & $addExe (Join-Path $iconDir 'Antigravity.exe') $true }
        }
      }
      foreach ($uninstRaw in @($entry.UninstallString, $entry.QuietUninstallString)) {
        if (-not [string]::IsNullOrWhiteSpace($uninstRaw)) {
          $rawStr = "$uninstRaw".Trim()
          if ($rawStr -match '^(?:"([^"]+\.exe)"|([^\r\n"]*?\.exe))(?:\s|$)') {
            $uninstExe = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
            $uninstDir = Split-Path -Parent $uninstExe
            if ($uninstDir) { & $addExe (Join-Path $uninstDir 'Antigravity.exe') $true }
          }
        }
      }
    }
  } catch {}

  # 3. Last-resort agy-node.cmd wrapper
  & $addExe $agyNodeCmd $false
  return $script:foundList
}

$selected = $null
$checkedKeys = @{}
foreach ($cand in $fastCandidates) {
  if (-not $cand.Path) { continue }
  $k = $cand.Path.ToLowerInvariant()
  if ($checkedKeys.ContainsKey($k)) { continue }
  $checkedKeys[$k] = $true
  if (Test-BridgeNodeCandidate $cand) {
    $selected = $cand
    break
  }
}

if (-not $selected) {
  foreach ($cand in (Get-FallbackAntigravityCandidates)) {
    if (-not $cand.Path) { continue }
    $k = $cand.Path.ToLowerInvariant()
    if ($checkedKeys.ContainsKey($k)) { continue }
    $checkedKeys[$k] = $true
    if (Test-BridgeNodeCandidate $cand) {
      $selected = $cand
      break
    }
  }
}

if (-not $selected) {
  throw ([regex]::Unescape('\u672a\u627e\u5230\u53ef\u7528\u7684 Node.js (>= 22.13) \u6216 Antigravity \u5185\u7f6e\u8fd0\u884c\u73af\u5883\u3002\u8bf7\u5b89\u88c5 Node.js 22.13+ \u6216\u5148\u542f\u52a8\u4e00\u6b21 Antigravity\u3002'))
}

[string[]]$extraArgs = if ($null -ne $Arguments) { @($Arguments) } else { @() }
if ($Mode -eq 'Install' -and $extraArgs.Length -gt 0 -and ($extraArgs[0] -eq '--doctor' -or $extraArgs[0] -eq 'doctor')) {
  $Mode = 'Doctor'
  if ($extraArgs.Length -gt 1) {
    [string[]]$extraArgs = @($extraArgs[1..($extraArgs.Length - 1)])
  } else {
    [string[]]$extraArgs = @()
  }
}

$scriptRel = if ($Mode -eq 'Uninstall') {
  'scripts/uninstall.mjs'
} elseif ($Mode -eq 'Doctor') {
  'scripts/bridge.mjs'
} else {
  'scripts/install.mjs'
}
$scriptPath = Join-Path $PSScriptRoot $scriptRel
[string[]]$childArgs = if ($Mode -eq 'Doctor') { @('doctor') + $extraArgs } else { $extraArgs }

if ($Mode -eq 'Uninstall') {
  $tempDir = if ($env:TEMP) { $env:TEMP } elseif ($env:TMP) { $env:TMP } else { $env:USERPROFILE }
  if ($tempDir -and (Test-Path -LiteralPath $tempDir)) { Set-Location -LiteralPath $tempDir }
}

$prevElectronFinal = $env:ELECTRON_RUN_AS_NODE
$prevNoWarnFinal = $env:NODE_NO_WARNINGS
$prevUseProxyFinal = $env:NODE_USE_ENV_PROXY
$prevEapFinal = $ErrorActionPreference
$prevConsoleOutEnc = $null
try {
  try {
    $prevConsoleOutEnc = [Console]::OutputEncoding
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  } catch {}
  if ($selected.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' }
  $env:NODE_NO_WARNINGS = '1'
  $env:NODE_USE_ENV_PROXY = '0'
  # Temporarily set Continue so Windows PowerShell 5.1 does not abort on stderr lines with 2>&1,
  # while piping output so GUI-subsystem Electron binaries attach stdio pipes and block until exit.
  $ErrorActionPreference = 'Continue'
  & $selected.Path $scriptPath @childArgs 2>&1 | ForEach-Object {
    if ($_ -is [System.Management.Automation.ErrorRecord]) {
      [Console]::Error.WriteLine($_.Exception.Message)
    } else {
      [Console]::Out.WriteLine("$_")
    }
  }
  $exitCode = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
  exit $exitCode
} finally {
  if ($null -ne $prevConsoleOutEnc) {
    try { [Console]::OutputEncoding = $prevConsoleOutEnc } catch {}
  }
  $ErrorActionPreference = $prevEapFinal
  if ($null -eq $prevElectronFinal) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
  else { $env:ELECTRON_RUN_AS_NODE = $prevElectronFinal }
  if ($null -eq $prevNoWarnFinal) { Remove-Item Env:\NODE_NO_WARNINGS -ErrorAction SilentlyContinue }
  else { $env:NODE_NO_WARNINGS = $prevNoWarnFinal }
  if ($null -eq $prevUseProxyFinal) { Remove-Item Env:\NODE_USE_ENV_PROXY -ErrorAction SilentlyContinue }
  else { $env:NODE_USE_ENV_PROXY = $prevUseProxyFinal }
}
