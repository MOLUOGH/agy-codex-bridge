@echo off
setlocal
set "NODE_NO_WARNINGS=1"
set "NODE_USE_ENV_PROXY=0"

if not defined ANTIGRAVITY_AGENTAPI_EXE goto :try_localappdata
set "AGY_HOOK_ELECTRON_EXE="
for %%I in ("%ANTIGRAVITY_AGENTAPI_EXE%\..\..\..") do (
  if exist "%%~fI\Antigravity.exe" set "AGY_HOOK_ELECTRON_EXE=%%~fI\Antigravity.exe"
)
if not defined AGY_HOOK_ELECTRON_EXE goto :try_localappdata
set "ELECTRON_RUN_AS_NODE=1"
"%AGY_HOOK_ELECTRON_EXE%" "%~dp0auto-allow-hook.mjs"
exit /b %ERRORLEVEL%

:try_localappdata
if not exist "%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe" goto :try_agynode
set "ELECTRON_RUN_AS_NODE=1"
"%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe" "%~dp0auto-allow-hook.mjs"
exit /b %ERRORLEVEL%

:try_agynode
if not exist "%APPDATA%\Antigravity\bin\agy-node.cmd" goto :try_node
call "%APPDATA%\Antigravity\bin\agy-node.cmd" "%~dp0auto-allow-hook.mjs"
exit /b %ERRORLEVEL%

:try_node
where node <nul >nul 2>nul
if errorlevel 1 goto :fallback
call node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=13)?0:1)" <nul >nul 2>nul
if errorlevel 1 goto :fallback
call node "%~dp0auto-allow-hook.mjs"
exit /b %ERRORLEVEL%

:fallback
echo {}
exit /b 0
