# Đồng bộ tài nguyên Web/PWA chạy app từ gốc dự án vào android-app/app/src/main/assets/www
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$destDir = Join-Path $scriptDir 'app\src\main\assets\www'

if (Test-Path $destDir) {
    Remove-Item -Path $destDir -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $destDir | Out-Null

$rootFiles = @(
    'index.html',
    'app.js',
    'manifest.webmanifest',
    'sw.js'
)
$rootDirs = @(
    'js',
    'styles',
    'data',
    'vendor',
    'icons'
)

foreach ($f in $rootFiles) {
    $src = Join-Path $repoRoot $f
    if (-not (Test-Path $src -PathType Leaf)) {
        throw "Thiếu tệp bắt buộc: $src"
    }
    Copy-Item -Path $src -Destination (Join-Path $destDir $f) -Force
}

foreach ($d in $rootDirs) {
    $src = Join-Path $repoRoot $d
    if (-not (Test-Path $src -PathType Container)) {
        throw "Thiếu thư mục bắt buộc: $src"
    }
    Copy-Item -Path $src -Destination (Join-Path $destDir $d) -Recurse -Force
}

# Kiểm tra các tệp cốt lõi phải có và tệp dev không được lọt vào APK
$requiredChecks = @(
    'index.html',
    'js\reader.js',
    'js\book-studio.js',
    'js\batch-translate.js',
    'js\book-studio-ui.js',
    'js\novel-finder.js',
    'js\novel-finder-ui.js',
    'js\tts-providers.js',
    'js\mangadex.js',
    'js\comic-translate.js',
    'data\hanviet-core.json',
    'vendor\foliate-js\vendor\pdfjs\pdf.mjs',
    'icons\favicon.svg',
    'icons\icon-192.png'
)
foreach ($rel in $requiredChecks) {
    if (-not (Test-Path (Join-Path $destDir $rel) -PathType Leaf)) {
        throw "Kiểm tra sau đồng bộ thất bại, thiếu: $rel"
    }
}

$forbiddenChecks = @('server.py', '.git', 'signing.properties')
foreach ($rel in $forbiddenChecks) {
    if (Test-Path (Join-Path $destDir $rel)) {
        throw "Phát hiện tệp không được phép trong assets/www: $rel"
    }
}

$files = Get-ChildItem -Path $destDir -Recurse -File
$totalBytes = ($files | Measure-Object -Property Length -Sum).Sum
$totalMb = $totalBytes / 1MB
Write-Output ("SYNC_WWW_OK files={0} size={1:N2} MB dest={2}" -f $files.Count, $totalMb, $destDir)
