$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir

$toolsDir = Join-Path $scriptDir ".tools"
$jdkDir = Join-Path $toolsDir "jdk17"
$sdkDir = Join-Path $toolsDir "android-sdk"
$gradleDir = Join-Path $toolsDir "gradle"

New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null

# 1. Portable OpenJDK 17 (Adoptium Temurin zip - zero Windows installation)
$javaExe = Get-ChildItem -Path $jdkDir -Filter "java.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $javaExe) {
    Write-Host "Downloading portable OpenJDK 17..." -ForegroundColor Cyan
    $jdkZip = Join-Path $toolsDir "jdk17.zip"
    $jdkUrl = "https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse"
    curl.exe -L --fail --silent --show-error -o $jdkZip $jdkUrl
    Expand-Archive -Path $jdkZip -DestinationPath $jdkDir -Force
    Remove-Item $jdkZip -Force
    $javaExe = Get-ChildItem -Path $jdkDir -Filter "java.exe" -Recurse | Select-Object -First 1
}
$env:JAVA_HOME = Split-Path -Parent (Split-Path -Parent $javaExe.FullName)
$env:PATH = "$($env:JAVA_HOME)\bin;$($env:PATH)"
$keytoolExe = Join-Path $env:JAVA_HOME "bin\keytool.exe"

# 2. Persistent Release Keystore (git-ignored) so future updates replace in-place seamlessly
$keystoreFile = Join-Path $scriptDir "release.keystore"
$keystorePropsFile = Join-Path $scriptDir "keystore.properties"
if (-not (Test-Path $keystoreFile)) {
    Write-Host "Generating persistent release keystore (git-ignored)..." -ForegroundColor Cyan
    $bytes = New-Object byte[] 16
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $ksPass = ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
    & $keytoolExe -genkeypair -v `
        -keystore $keystoreFile `
        -storepass $ksPass `
        -keypass $ksPass `
        -alias "fixurenglish" `
        -keyalg RSA `
        -keysize 2048 `
        -validity 10000 `
        -dname "CN=FixUrEnglish, OU=Mobile, O=TheMido, L=Internet, ST=Net, C=IR"
    @(
        "STORE_FILE=release.keystore"
        "STORE_PASSWORD=$ksPass"
        "KEY_ALIAS=fixurenglish"
        "KEY_PASSWORD=$ksPass"
    ) | Set-Content -Path $keystorePropsFile -Encoding ASCII
}

# 3. Portable Gradle 8.10.2
$gradleBat = Get-ChildItem -Path $gradleDir -Filter "gradle.bat" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $gradleBat) {
    Write-Host "Downloading portable Gradle 8.10.2..." -ForegroundColor Cyan
    $gradleZip = Join-Path $toolsDir "gradle.zip"
    curl.exe -L --fail --silent --show-error -o $gradleZip "https://services.gradle.org/distributions/gradle-8.10.2-bin.zip"
    Expand-Archive -Path $gradleZip -DestinationPath $gradleDir -Force
    Remove-Item $gradleZip -Force
    $gradleBat = Get-ChildItem -Path $gradleDir -Filter "gradle.bat" -Recurse | Select-Object -First 1
}

# 4. Portable Android SDK Command-line Tools + Platform 35 + Build-Tools 35.0.0
$sdkManager = Join-Path $sdkDir "cmdline-tools\latest\bin\sdkmanager.bat"
if (-not (Test-Path $sdkManager)) {
    Write-Host "Downloading Android SDK command-line tools..." -ForegroundColor Cyan
    $cmdZip = Join-Path $toolsDir "cmdline-tools.zip"
    curl.exe -L --fail --silent --show-error -o $cmdZip "https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip"
    $tmpExtract = Join-Path $toolsDir "cmdline-tmp"
    Expand-Archive -Path $cmdZip -DestinationPath $tmpExtract -Force
    New-Item -ItemType Directory -Force -Path (Join-Path $sdkDir "cmdline-tools") | Out-Null
    Move-Item -Path (Join-Path $tmpExtract "cmdline-tools") -Destination (Join-Path $sdkDir "cmdline-tools\latest")
    Remove-Item $cmdZip -Force
    Remove-Item $tmpExtract -Recurse -Force
}

$env:ANDROID_HOME = $sdkDir
$env:ANDROID_SDK_ROOT = $sdkDir

if (-not (Test-Path (Join-Path $sdkDir "platforms\android-35"))) {
    Write-Host "Installing Android Platform 35 & Build-Tools 35.0.0..." -ForegroundColor Cyan
    $yesStream = ("y`n" * 25)
    $yesStream | & $sdkManager "--sdk_root=$sdkDir" --licenses | Out-Null
    & $sdkManager "--sdk_root=$sdkDir" "platform-tools" "platforms;android-35" "build-tools;35.0.0"
}

$escapedSdk = $sdkDir.Replace("\", "\\")
Set-Content -Path (Join-Path $scriptDir "local.properties") -Value "sdk.dir=$escapedSdk" -Encoding ASCII

# Read version name for output filename
$versionName = "1.0.0"
$verFile = Join-Path $scriptDir "version.properties"
if (Test-Path $verFile) {
    $m = Select-String -Path $verFile -Pattern "^VERSION_NAME=(.+)$"
    if ($m) { $versionName = $m.Matches[0].Groups[1].Value.Trim() }
}

Write-Host "Building FixUrEnglish v$versionName universal release APK (Android 6.0 - 15+)..." -ForegroundColor Green
& $gradleBat.FullName assembleRelease

$apkSrc = Join-Path $scriptDir "app\build\outputs\apk\release\app-release.apk"
if (Test-Path $apkSrc) {
    $distDir = Join-Path $scriptDir "dist"
    New-Item -ItemType Directory -Force -Path $distDir | Out-Null
    $apkOut = Join-Path $distDir "FixUrEnglish-v$versionName.apk"
    Copy-Item -Path $apkSrc -Destination $apkOut -Force
    $sizeMB = [math]::Round((Get-Item $apkOut).Length / 1MB, 2)
    Write-Host ""
    Write-Host "SUCCESS! Universal Android APK ready at:" -ForegroundColor Green
    Write-Host "  $apkOut ($sizeMB MB)" -ForegroundColor Cyan
} else {
    Write-Error "APK build failed: app-release.apk not found."
}
