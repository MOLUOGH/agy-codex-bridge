[CmdletBinding(PositionalBinding = $false)]
param(
  [ValidateSet('Install', 'Uninstall', 'Doctor')][string]$Mode = 'Install',
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments
)
$ErrorActionPreference = 'Stop'

$fastCandidates = @()
foreach ($nc in @(Get-Command node -CommandType Application -ErrorAction SilentlyContinue)) {
  if ($nc -and $nc.Source -and ([string]$nc.Source -match '\.(?:exe|com|cmd|bat)$')) {
    $fastCandidates += @{ Path = [string]$nc.Source; Electron = $false }
  }
}

$appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE 'AppData\Roaming' }
$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
if ($env:ANTIGRAVITY_AGENTAPI_EXE -and ($env:ANTIGRAVITY_AGENTAPI_EXE -match '[\\/]resources[\\/]bin[\\/]language_server[^\\/]*\.exe$')) {
  $apiBinDir = Split-Path -Parent $env:ANTIGRAVITY_AGENTAPI_EXE
  $apiResDir = if ($apiBinDir) { Split-Path -Parent $apiBinDir } else { $null }
  $apiAppDir = if ($apiResDir) { Split-Path -Parent $apiResDir } else { $null }
  if ($apiAppDir) {
    $fastCandidates += @{ Path = (Join-Path $apiAppDir 'Antigravity.exe'); Electron = $true }
  }
}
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
  if (-not $cand -or -not $cand.Path -or ($cand.Path -is [System.Array])) { return $false }
  $candPath = [string]$cand.Path
  if (-not (Test-Path -LiteralPath $candPath)) { return $false }
  $prevElectron = $env:ELECTRON_RUN_AS_NODE
  $prevNoWarn = $env:NODE_NO_WARNINGS
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    if ($cand.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' }
    $env:NODE_NO_WARNINGS = '1'
    # Pipe output so Windows PowerShell 5.1 attaches stdout/wait handles to GUI-subsystem Electron binaries
    $ver = (& $candPath --version 2>$null | ForEach-Object { "$_" }) -join ''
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

  # 2. Probe Windows Registry Uninstall entries (HKCU / HKLM / WOW6432Node) via .NET Registry API
  # (fast on hosts with many installed packages and preserves full UTF-16LE Unicode paths)
  $regHives = @(
    @([Microsoft.Win32.Registry]::CurrentUser, 'Software\Microsoft\Windows\CurrentVersion\Uninstall'),
    @([Microsoft.Win32.Registry]::LocalMachine, 'Software\Microsoft\Windows\CurrentVersion\Uninstall'),
    @([Microsoft.Win32.Registry]::LocalMachine, 'Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')
  )
  foreach ($hiveSpec in $regHives) {
    try {
      $baseKey = $hiveSpec[0].OpenSubKey($hiveSpec[1])
      if (-not $baseKey) { continue }
      try {
        foreach ($subName in $baseKey.GetSubKeyNames()) {
          try {
            $subKey = $baseKey.OpenSubKey($subName)
            if (-not $subKey) { continue }
            try {
              $dispName = [string]$subKey.GetValue('DisplayName', '')
              $dispIcon = [string]$subKey.GetValue('DisplayIcon', '')
              $uninstStr = [string]$subKey.GetValue('UninstallString', '')
              $quietUninst = [string]$subKey.GetValue('QuietUninstallString', '')
              if (
                $dispName -match 'Antigravity' -or
                $dispIcon -match 'Antigravity\.exe' -or
                $uninstStr -match 'Antigravity' -or
                $quietUninst -match 'Antigravity' -or
                $subName -match 'Antigravity'
              ) {
                foreach ($dirProp in @([string]$subKey.GetValue('InstallLocation', ''), [string]$subKey.GetValue('Inno Setup: App Path', ''))) {
                  if (-not [string]::IsNullOrWhiteSpace($dirProp)) {
                    $cleanDir = $dirProp.Trim().Trim('"').TrimEnd('\', '/')
                    if ($cleanDir) { & $addExe (Join-Path $cleanDir 'Antigravity.exe') $true }
                  }
                }
                if (-not [string]::IsNullOrWhiteSpace($dispIcon)) {
                  $iconPath = $dispIcon.Trim() -replace ',\s*-?\d+\s*$', ''
                  $iconPath = $iconPath.Trim('"')
                  if ($iconPath -match 'Antigravity\.exe$') {
                    & $addExe $iconPath $true
                  } elseif ($iconPath -match '\.exe$') {
                    $iconDir = Split-Path -Parent $iconPath
                    if ($iconDir) { & $addExe (Join-Path $iconDir 'Antigravity.exe') $true }
                  }
                }
                foreach ($uninstRaw in @($uninstStr, $quietUninst)) {
                  if (-not [string]::IsNullOrWhiteSpace($uninstRaw)) {
                    $rawStr = $uninstRaw.Trim()
                    if ($rawStr -match '^(?:"([^"]+\.exe)"|([^\r\n"]*?\.exe))(?:\s|$)') {
                      $uninstExe = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
                      $uninstDir = Split-Path -Parent $uninstExe
                      if ($uninstDir) { & $addExe (Join-Path $uninstDir 'Antigravity.exe') $true }
                    }
                  }
                }
              }
            } finally {
              $subKey.Dispose()
            }
          } catch {}
        }
      } finally {
        $baseKey.Dispose()
      }
    } catch {}
  }

  # 3. Standard MSI Node.js install path fallback (for shells opened before PATH refresh)
  $progFiles = if ($env:ProgramFiles) { $env:ProgramFiles } else { 'C:\Program Files' }
  & $addExe (Join-Path $progFiles 'nodejs\node.exe') $false

  # 4. Last-resort agy-node.cmd wrapper
  & $addExe $agyNodeCmd $false
  return $script:foundList
}

$selected = $null
$checkedKeys = @{}
foreach ($cand in $fastCandidates) {
  if (-not $cand.Path -or ($cand.Path -is [System.Array])) { continue }
  $k = ([string]$cand.Path).ToLowerInvariant()
  if ($checkedKeys.ContainsKey($k)) { continue }
  $checkedKeys[$k] = $true
  if (Test-BridgeNodeCandidate $cand) {
    $selected = $cand
    break
  }
}

if (-not $selected) {
  foreach ($cand in (Get-FallbackAntigravityCandidates)) {
    if (-not $cand.Path -or ($cand.Path -is [System.Array])) { continue }
    $k = ([string]$cand.Path).ToLowerInvariant()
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

function Format-Win32Arg([string]$arg) {
  if ($null -eq $arg -or $arg.Length -eq 0) { return '""' }
  if ($arg -notmatch '[\s"]') { return $arg }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bsCount = 0
  for ($i = 0; $i -lt $arg.Length; $i++) {
    $ch = $arg[$i]
    if ($ch -eq '\') {
      $bsCount++
    } elseif ($ch -eq '"') {
      if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount * 2); $bsCount = 0 }
      [void]$sb.Append('\"')
    } else {
      if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount); $bsCount = 0 }
      [void]$sb.Append($ch)
    }
  }
  if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount * 2) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

# For native .exe runtimes (node.exe / Antigravity.exe), launch via ProcessStartInfo and forward
# raw UTF-8 streams directly when redirected (immune to headless ERROR_INVALID_HANDLE on
# [Console]::OutputEncoding and CP437/CP1252 mojibake) without mutating caller env vars.
if ([string]$selected.Path -notmatch '\.(?:cmd|bat)$') {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = [string]$selected.Path
  [string[]]$allArgs = @([string]$scriptPath) + $childArgs
  $psi.Arguments = (($allArgs | ForEach-Object { Format-Win32Arg ([string]$_) }) -join ' ')
  $psi.WorkingDirectory = (Get-Location).ProviderPath
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  if ($selected.Electron) { $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1' }
  $psi.EnvironmentVariables['NODE_NO_WARNINGS'] = '1'
  $psi.EnvironmentVariables['NODE_USE_ENV_PROXY'] = '0'

  $proc = [System.Diagnostics.Process]::Start($psi)
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $outRedirected = [Console]::IsOutputRedirected
  $errRedirected = [Console]::IsErrorRedirected
  $outDst = $null
  $errDst = $null
  $outReader = $null
  $errReader = $null
  try {
    if ($outRedirected) {
      $outDst = [Console]::OpenStandardOutput()
      $tOut = $proc.StandardOutput.BaseStream.CopyToAsync($outDst)
    } else {
      $outReader = New-Object System.IO.StreamReader($proc.StandardOutput.BaseStream, $utf8NoBom)
      $tOut = $outReader.ReadToEndAsync()
    }
    if ($errRedirected) {
      $errDst = [Console]::OpenStandardError()
      $tErr = $proc.StandardError.BaseStream.CopyToAsync($errDst)
    } else {
      $errReader = New-Object System.IO.StreamReader($proc.StandardError.BaseStream, $utf8NoBom)
      $tErr = $errReader.ReadToEndAsync()
    }
    $proc.WaitForExit()
    $tOut.Wait()
    $tErr.Wait()
    if ($outRedirected) {
      $outDst.Flush()
    } elseif ($tOut.Result) {
      [Console]::Out.Write($tOut.Result)
    }
    if ($errRedirected) {
      $errDst.Flush()
    } elseif ($tErr.Result) {
      [Console]::Error.Write($tErr.Result)
    }
    $exitCode = [int]$proc.ExitCode
  } finally {
    if ($outReader) { try { $outReader.Dispose() } catch {} }
    if ($errReader) { try { $errReader.Dispose() } catch {} }
    try { $proc.Dispose() } catch {}
  }
  exit $exitCode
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
  & ([string]$selected.Path) $scriptPath @childArgs 2>&1 | ForEach-Object {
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
