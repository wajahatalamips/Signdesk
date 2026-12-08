# Builds the SignDesk Connector installer (MSI) into installer\bin\Release.
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1
# Optional: put libzkfp.dll (64-bit, from the ZKFinger SDK) in installer\sdk\ to bundle it.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$dotnet = (Get-Command dotnet -ErrorAction SilentlyContinue).Source
if (-not $dotnet) { $dotnet = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe' }
if (-not (Test-Path $dotnet)) { $dotnet = Join-Path $env:LOCALAPPDATA 'Programs\dotnet\dotnet.exe' }
$publish = Join-Path $PSScriptRoot 'publish'
if (Test-Path $publish) { Remove-Item -Recurse -Force $publish }

& $dotnet test (Join-Path $root 'tests\SignDesk.Connector.Tests') -c Release --nologo
if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
foreach ($p in 'src\SignDesk.Connector', 'src\SignDesk.Connector.Poc') {
  & $dotnet publish (Join-Path $root $p) -c Release -o $publish --nologo -p:DebugType=none
  if ($LASTEXITCODE -ne 0) { throw "Publishing $p failed" }
}
& $dotnet build (Join-Path $PSScriptRoot 'SignDesk.Connector.Installer.wixproj') -c Release --nologo
if ($LASTEXITCODE -ne 0) { throw 'Installer build failed' }
Get-ChildItem (Join-Path $PSScriptRoot 'bin\x64\Release') -Filter *.msi | ForEach-Object { Write-Host "Built $($_.FullName)" }
