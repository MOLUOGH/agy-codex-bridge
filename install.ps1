[CmdletBinding(PositionalBinding = $false)]
param(
  [ValidateSet('Install', 'Uninstall', 'Doctor')][string]$Mode = 'Install',
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments
)
$ErrorActionPreference = 'Stop'
$origCwd = (Get-Location).ProviderPath

$fastCandidates = @()
foreach ($nc in @(Get-Command node -CommandType Application -All -ErrorAction SilentlyContinue)) {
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

function Format-BatchEnvValue([string]$val) {
  if ($null -eq $val) { return '' }
  if ($val -match "[\r\n`0]") {
    throw 'Invalid control character in Windows batch argument'
  }
  $prepared = $val
  if ($prepared.Contains('"')) {
    if ($prepared -match '[&|<>^()%!]') {
      throw 'Unsafe double-quote combined with cmd.exe metacharacters in Windows batch argument'
    }
    $prepared = [regex]::Replace($prepared, '(\\*)"', '$1$1\"')
  }
  return [regex]::Replace($prepared, '(\\+)$', '$1$1')
}

function Test-BridgeNodeCandidate($cand) {
  if (-not $cand -or -not $cand.Path -or ($cand.Path -is [System.Array])) { return $false }
  $candPath = [string]$cand.Path
  if (-not (Test-Path -LiteralPath $candPath)) { return $false }
  if ($candPath -match '\.(?:cmd|bat)$') {
    if ($candPath -match '["\r\n]') { return $false }
    try {
      $probePsi = New-Object System.Diagnostics.ProcessStartInfo
      $probePsi.FileName = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }
      $probePsi.Arguments = '/d /v:off /s /c ""%_AGY_CMD_FILE%" "%_AGY_CMD_ARG_0%""'
      $probePsi.UseShellExecute = $false
      $probePsi.CreateNoWindow = $true
      $probePsi.RedirectStandardOutput = $true
      $probePsi.RedirectStandardError = $true
      if ($cand.Electron) { $probePsi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1' }
      $probePsi.EnvironmentVariables['NODE_NO_WARNINGS'] = '1'
      $probePsi.EnvironmentVariables['_AGY_CMD_FILE'] = [regex]::Replace($candPath, '(\\+)$', '$1$1')
      $probePsi.EnvironmentVariables['_AGY_CMD_ARG_0'] = '--version'
      $probeProc = [System.Diagnostics.Process]::Start($probePsi)
      try {
        $probeVer = $probeProc.StandardOutput.ReadToEnd()
        [void]$probeProc.StandardError.ReadToEnd()
        $probeProc.WaitForExit()
        if ($probeProc.ExitCode -eq 0 -and "$probeVer".Trim() -match '^v(\d+)\.(\d+)\.\d+') {
          $maj = [int]$Matches[1]
          $min = [int]$Matches[2]
          if ($maj -gt 22 -or ($maj -eq 22 -and $min -ge 13)) {
            return $true
          }
        }
      } finally {
        try { $probeProc.Dispose() } catch {}
      }
    } catch {
      return $false
    }
    return $false
  }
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
if ($Mode -eq 'Install' -and $extraArgs.Length -gt 0) {
  if ($extraArgs[0] -eq '--uninstall') {
    $Mode = 'Uninstall'
    $extraArgs = if ($extraArgs.Length -gt 1) { [string[]]@($extraArgs[1..($extraArgs.Length - 1)]) } else { [string[]]@() }
  } elseif ($extraArgs[0] -eq '--doctor' -or $extraArgs[0] -eq 'doctor') {
    $Mode = 'Doctor'
    $extraArgs = if ($extraArgs.Length -gt 1) { [string[]]@($extraArgs[1..($extraArgs.Length - 1)]) } else { [string[]]@() }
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

$exitCode = 0
try {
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

  # Launch both native .exe runtimes and .cmd/.bat shims via ProcessStartInfo with explicit UTF-8
  # StreamReaders so caller env vars are never mutated, headless FreeConsole() runners cannot
  # corrupt Unicode via OEM CP437/CP936, and PowerShell pipelines ($x = & install.ps1 / | Out-Null) work.
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.WorkingDirectory = (Get-Location).ProviderPath
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  if ($selected.Electron) { $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1' }
  $psi.EnvironmentVariables['NODE_NO_WARNINGS'] = '1'
  $psi.EnvironmentVariables['NODE_USE_ENV_PROXY'] = '0'
  $psi.EnvironmentVariables['AGY_ORIG_CWD'] = if ($env:AGY_ORIG_CWD) { [string]$env:AGY_ORIG_CWD } else { [string]$origCwd }

  $isBatchRuntime = ([string]$selected.Path -match '\.(?:cmd|bat)$')
  if ($isBatchRuntime) {
    $comSpec = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }
    $psi.FileName = $comSpec
    $staleEnvKeys = @()
    foreach ($ek in $psi.EnvironmentVariables.Keys) {
      if ([string]$ek -match '^_AGY_CMD_(?:FILE|ARG_\d+)$') { $staleEnvKeys += [string]$ek }
    }
    foreach ($sk in $staleEnvKeys) { $psi.EnvironmentVariables.Remove($sk) }
    $psi.EnvironmentVariables['_AGY_CMD_FILE'] = [regex]::Replace([string]$selected.Path, '(\\+)$', '$1$1')
    [string[]]$allBatchArgs = @([string]$scriptPath) + $childArgs
    $cmdRefs = @('"%_AGY_CMD_FILE%"')
    for ($idx = 0; $idx -lt $allBatchArgs.Length; $idx++) {
      $psi.EnvironmentVariables["_AGY_CMD_ARG_$idx"] = (Format-BatchEnvValue ([string]$allBatchArgs[$idx]))
      $cmdRefs += ('"%_AGY_CMD_ARG_' + $idx + '%"')
    }
    $psi.Arguments = '/d /v:off /s /c "' + ($cmdRefs -join ' ') + '"'
  } else {
    $psi.FileName = [string]$selected.Path
    [string[]]$allArgs = @([string]$scriptPath) + $childArgs
    $psi.Arguments = (($allArgs | ForEach-Object { Format-Win32Arg ([string]$_) }) -join ' ')
  }

  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $proc = [System.Diagnostics.Process]::Start($psi)
  $outReader = $null
  $errReader = $null
  $outText = ''
  $errText = ''
  try {
    $outReader = New-Object System.IO.StreamReader($proc.StandardOutput.BaseStream, $utf8NoBom)
    $errReader = New-Object System.IO.StreamReader($proc.StandardError.BaseStream, $utf8NoBom)
    $tOut = $outReader.ReadToEndAsync()
    $tErr = $errReader.ReadToEndAsync()
    $proc.WaitForExit()
    $tOut.Wait()
    $tErr.Wait()
    $outText = $tOut.Result
    $errText = $tErr.Result
    $exitCode = [int]$proc.ExitCode
  } finally {
    if ($outReader) { try { $outReader.Dispose() } catch {} }
    if ($errReader) { try { $errReader.Dispose() } catch {} }
    try { $proc.Dispose() } catch {}
  }

  $invLine = [string]$MyInvocation.Line
  $invPrefix = if ($invLine -and $MyInvocation.OffsetInLine -gt 1) {
    $invLine.Substring(0, [Math]::Min($invLine.Length, $MyInvocation.OffsetInLine - 1))
  } else { '' }
  $isPsCaptured = (($MyInvocation.PipelineLength -gt 1) -and (-not [string]::IsNullOrWhiteSpace($invLine))) -or ($invPrefix -match '(?:=|\()\s*$')

  $prevConsoleOutEnc = $null
  $utf8ConsoleReady = $false
  try {
    if ([Console]::OutputEncoding.CodePage -eq 65001) {
      $utf8ConsoleReady = $true
    } else {
      $prevConsoleOutEnc = [Console]::OutputEncoding
      [Console]::OutputEncoding = $utf8NoBom
      $utf8ConsoleReady = ([Console]::OutputEncoding.CodePage -eq 65001)
    }
  } catch {}

  try {
    if ($outText) {
      if ([Console]::IsOutputRedirected -and -not $utf8ConsoleReady -and -not $isPsCaptured) {
        # Headless redirected execution without a Win32 console handle (e.g. CI service / FreeConsole()):
        # write raw UTF-8 bytes directly to STD_OUTPUT_HANDLE so CP437/CP936 cannot corrupt Unicode.
        $outBytes = $utf8NoBom.GetBytes($outText)
        $outDst = [Console]::OpenStandardOutput()
        $outDst.Write($outBytes, 0, $outBytes.Length)
        $outDst.Flush()
      } else {
        $trimmedOut = $outText -replace '\r?\n$', ''
        foreach ($line in ($trimmedOut -split '\r?\n')) {
          Write-Output $line
        }
      }
    }
    if ($errText) {
      if ([Console]::IsErrorRedirected) {
        $errBytes = $utf8NoBom.GetBytes($errText)
        $errDst = [Console]::OpenStandardError()
        $errDst.Write($errBytes, 0, $errBytes.Length)
        $errDst.Flush()
      } else {
        [Console]::Error.Write($errText)
      }
    }
  } finally {
    if ($null -ne $prevConsoleOutEnc) {
      try { [Console]::OutputEncoding = $prevConsoleOutEnc } catch {}
    }
  }
} finally {
  if ($origCwd -and (Test-Path -LiteralPath $origCwd)) {
    try { Set-Location -LiteralPath $origCwd } catch {}
  }
}
exit $exitCode
