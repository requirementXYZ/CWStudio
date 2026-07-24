# Creates a Start Menu shortcut for CW Studio (the tray launcher).
# Run once:  powershell -ExecutionPolicy Bypass -File cwstudio\create-shortcut.ps1
$base = $PSScriptRoot
$pythonw = (Get-Command pythonw -ErrorAction SilentlyContinue).Source
if (-not $pythonw) {
    $py = (Get-Command python -ErrorAction Stop).Source
    $pythonw = Join-Path (Split-Path $py) 'pythonw.exe'
}
$lnkPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'CW Studio.lnk'
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($lnkPath)
$lnk.TargetPath = $pythonw
$lnk.Arguments = '"' + (Join-Path $base 'tray.pyw') + '"'
$lnk.WorkingDirectory = $base
$lnk.IconLocation = (Join-Path $base 'cwstudio.ico') + ',0'
$lnk.Description = 'CW Studio — Morse decoder and keyer'
$lnk.Save()
Write-Output "Created: $lnkPath"
