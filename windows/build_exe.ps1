$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir

$venvPython = Join-Path $scriptDir ".venv\Scripts\python.exe"
$venvPyInstaller = Join-Path $scriptDir ".venv\Scripts\pyinstaller.exe"

if (-not (Test-Path $venvPython)) {
    Write-Host "Creating Python virtual environment..."
    python -m venv .venv
    & ".\.venv\Scripts\pip.exe" install -r requirements.txt pyinstaller
}

Write-Host "Generating application icon..."
& $venvPython generate_icon.py

$extraArgs = @()
if (Test-Path (Join-Path $scriptDir "local_secrets.py")) {
    Write-Host "Embedding local_secrets.py into portable exe (git-ignored)..." -ForegroundColor Yellow
    $extraArgs += @("--hidden-import", "local_secrets")
}

Write-Host "Building standalone portable TelegramEngFix.exe..."
& $venvPyInstaller `
    --noconfirm `
    --clean `
    --onefile `
    --windowed `
    --name "TelegramEngFix" `
    --icon "app_icon.ico" `
    --exclude-module PySide6.QtWebEngineCore `
    --exclude-module PySide6.QtWebEngineWidgets `
    --exclude-module PySide6.QtWebEngineQuick `
    --exclude-module PySide6.QtPdf `
    --exclude-module PySide6.QtPdfWidgets `
    --exclude-module PySide6.QtQml `
    --exclude-module PySide6.QtQuick `
    --exclude-module PySide6.QtQuickWidgets `
    --exclude-module PySide6.Qt3DCore `
    --exclude-module PySide6.QtMultimedia `
    --exclude-module PySide6.QtMultimediaWidgets `
    --exclude-module PySide6.QtNetwork `
    --exclude-module PySide6.QtSql `
    --exclude-module PySide6.QtCharts `
    --exclude-module PySide6.QtDesigner `
    --exclude-module PySide6.QtSvg `
    --exclude-module PySide6.QtOpenGL `
    --exclude-module PySide6.QtBluetooth `
    --exclude-module PySide6.QtSensors `
    @extraArgs `
    main.py

$exePath = Join-Path $scriptDir "dist\TelegramEngFix.exe"
if (Test-Path $exePath) {
    $sizeMB = [math]::Round((Get-Item $exePath).Length / 1MB, 1)
    Write-Host ""
    Write-Host "SUCCESS! Portable exe ready at:" -ForegroundColor Green
    Write-Host "  $exePath ($sizeMB MB)" -ForegroundColor Cyan
} else {
    Write-Error "Build failed: TelegramEngFix.exe not found."
}
