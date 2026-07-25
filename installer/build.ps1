# Builds the CW Studio MSI.
#
# Prerequisites:
#   pip install pyinstaller pywin32
#   dotnet tool install --global wix --version 5.0.2
#   wix extension add --global WixToolset.Util.wixext/5.0.2
#
# Produces build_out\CWStudio-<version>-x64.msi

$ErrorActionPreference = 'Stop'
$version = '1.0.8'
$root = Split-Path $PSScriptRoot -Parent
$src = Join-Path $root 'src'
$out = Join-Path $root 'build_out'
$env:PATH += ";$env:USERPROFILE\.dotnet\tools"

New-Item -ItemType Directory -Force -Path $out | Out-Null
$icon = Join-Path $src 'cwstudio.ico'

# PyInstaller needs .py sources; the tray ships as .pyw so it runs without a console
$trayBuild = Join-Path $env:TEMP 'cwstudio_tray_build.py'
$svcBuild = Join-Path $env:TEMP 'cwstudio_service_build.py'
Copy-Item (Join-Path $src 'tray.pyw') $trayBuild -Force
Copy-Item (Join-Path $src 'server.py') $svcBuild -Force

Write-Host 'Building CWStudio.exe (tray launcher)...'
python -m PyInstaller --noconfirm --clean --onefile --windowed --name CWStudio `
    --icon "$icon" --distpath "$out\dist" --workpath "$out\work" --specpath $out $trayBuild | Out-Null

Write-Host 'Building CWStudioService.exe (local service)...'
python -m PyInstaller --noconfirm --clean --onefile --windowed --name CWStudioService `
    --icon "$icon" --distpath "$out\dist" --workpath "$out\work" --specpath $out $svcBuild | Out-Null

Write-Host 'Staging payload...'
$payload = Join-Path $out 'payload'
if (Test-Path $payload) { Remove-Item $payload -Recurse -Force }
New-Item -ItemType Directory -Force -Path $payload | Out-Null
Copy-Item "$out\dist\CWStudio.exe", "$out\dist\CWStudioService.exe" $payload
Get-ChildItem $src -Include *.html, *.js, *.ico -Recurse | Copy-Item -Destination $payload

Write-Host 'Building MSI...'
Copy-Item (Join-Path $PSScriptRoot 'CWStudio.wxs') $out -Force
Push-Location $out
try {
    wix build CWStudio.wxs -o "CWStudio-$version-x64.msi" -arch x64 `
        -ext WixToolset.Util.wixext
}
finally { Pop-Location }

Write-Host "Done: $out\CWStudio-$version-x64.msi"
