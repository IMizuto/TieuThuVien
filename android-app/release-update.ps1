param(
    [string]$JdkHome = "D:\AndroidTools\jdk17",
    [string]$SdkHome = "D:\AndroidTools\sdk",
    [string]$Notes = "Cập nhật phiên bản mới.",
    [string]$RepoSlug = "IMizuto/TieuThuVien",
    [switch]$Publish
)

$ErrorActionPreference = "Stop"
$env:JAVA_HOME = $JdkHome
$env:ANDROID_HOME = $SdkHome

$appName = "TieuThuVien"
$root = $PSScriptRoot
Push-Location $root
try {
    $signingProps = Join-Path $root "signing.properties"
    if (-not (Test-Path $signingProps -PathType Leaf)) {
        throw "Thiếu android-app\signing.properties để ký APK Release."
    }

    # 1. Đồng bộ tài nguyên Web mới nhất vào assets/www
    & powershell -ExecutionPolicy Bypass -File (Join-Path $root "sync-www.ps1")
    if ($LASTEXITCODE -ne 0) { throw "Đồng bộ assets/www thất bại." }

    # 2. Đọc versionCode / versionName từ app/build.gradle.kts
    $buildGradle = Get-Content (Join-Path $root "app\build.gradle.kts") -Raw
    $versionCode = ([regex]::Match($buildGradle, 'versionCode\s*=\s*(\d+)')).Groups[1].Value
    $versionName = ([regex]::Match($buildGradle, 'versionName\s*=\s*"([^"]+)"')).Groups[1].Value
    if (-not $versionCode -or -not $versionName) {
        throw "Không đọc được versionCode / versionName trong app/build.gradle.kts"
    }

    # 3. Chạy unit tests + build APK Release (tối ưu RAM 8 GB: --max-workers=1 --no-daemon)
    $needsSubst = $root -match '[^\x00-\x7F]'
    if ($needsSubst) {
        $drv = @('V:', 'W:', 'X:', 'Y:', 'Z:') | Where-Object { -not (Test-Path $_) } | Select-Object -First 1
        if (-not $drv) { throw "Không còn ổ đĩa ảo trống để ánh xạ tạm." }
        subst $drv $root
        try {
            cmd /c "cd /d $drv\ && gradlew.bat testDebugUnitTest assembleRelease --max-workers=1 --console=plain --no-daemon"
            if ($LASTEXITCODE -ne 0) { throw "Build testDebugUnitTest / assembleRelease thất bại." }
        } finally {
            subst $drv /D
        }
    } else {
        .\gradlew.bat testDebugUnitTest assembleRelease --max-workers=1 --console=plain --no-daemon
        if ($LASTEXITCODE -ne 0) { throw "Build testDebugUnitTest / assembleRelease thất bại." }
    }

    # 4. Xuất dist/TieuThuVien.apk và dist/version.json (UTF-8 không BOM)
    $apkSource = Join-Path $root "app\build\outputs\apk\release\app-release.apk"
    if (-not (Test-Path $apkSource -PathType Leaf)) {
        throw "Không tìm thấy $apkSource"
    }

    $distDir = Join-Path $root "dist"
    New-Item -ItemType Directory -Force -Path $distDir | Out-Null
    $apkFileName = "$appName.apk"
    $apkTarget = Join-Path $distDir $apkFileName
    Copy-Item $apkSource $apkTarget -Force

    $hash = (Get-FileHash $apkTarget -Algorithm SHA256).Hash.ToLowerInvariant()
    $apkUrl = "https://github.com/$RepoSlug/releases/latest/download/$apkFileName"

    $manifest = [ordered]@{
        versionCode = [int]$versionCode
        versionName = $versionName
        apkUrl      = $apkUrl
        sha256      = $hash
        notes       = $Notes
    } | ConvertTo-Json -Depth 3

    $versionFile = Join-Path $distDir "version.json"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($versionFile, $manifest, $utf8NoBom)

    $apkSizeBytes = (Get-Item $apkTarget).Length
    $apkSizeMb = $apkSizeBytes / 1MB
    Write-Output "=== ĐÃ ĐÓNG GÓI RELEASE: $versionName (code $versionCode) ==="
    Write-Output ("APK: {0} ({1} bytes / {2:N2} MB)" -f $apkTarget, $apkSizeBytes, $apkSizeMb)
    Write-Output "SHA-256: $hash"
    Write-Output "Feed: $versionFile"

    # 5. Tùy chọn phát hành lên GitHub Releases
    if ($Publish) {
        $tag = "v$versionName"
        $tmp = Join-Path $env:TEMP "ttv_git_cred_in.txt"
        [System.IO.File]::WriteAllText($tmp, "protocol=https`nhost=github.com`n`n", $utf8NoBom)
        $out = cmd /c "git credential fill < `"$tmp`""
        Remove-Item -Force $tmp -ErrorAction SilentlyContinue
        $token = (($out -split "`r?`n") | Where-Object { $_ -match '^password=' }) -replace '^password=', ''
        if (-not $token) { throw "Không lấy được GitHub token từ Git Credential Manager." }

        $headers = @{
            Authorization          = "Bearer $token"
            Accept                 = "application/vnd.github+json"
            "User-Agent"           = "TieuThuVien-Android-Updater"
            "X-GitHub-Api-Version" = "2022-11-28"
        }

        $rel = $null
        try {
            $rel = Invoke-RestMethod -Method Get -Uri "https://api.github.com/repos/$RepoSlug/releases/tags/$tag" -Headers $headers
        } catch {}

        $bodyBytes = $utf8NoBom.GetBytes((@{
            tag_name   = $tag
            name       = "Tiểu Thư Viện $versionName"
            body       = "$Notes`n`n- Mã phiên bản: $versionCode`n- SHA-256: ``$hash``"
            draft      = $false
            prerelease = $false
        } | ConvertTo-Json -Compress))

        if ($rel) {
            $rel = Invoke-RestMethod -Method Patch -Uri "https://api.github.com/repos/$RepoSlug/releases/$($rel.id)" -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bodyBytes
            foreach ($asset in $rel.assets) {
                if ($asset.name -in @($apkFileName, "version.json")) {
                    Invoke-RestMethod -Method Delete -Uri "https://api.github.com/repos/$RepoSlug/releases/assets/$($asset.id)" -Headers $headers | Out-Null
                }
            }
        } else {
            $rel = Invoke-RestMethod -Method Post -Uri "https://api.github.com/repos/$RepoSlug/releases" -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bodyBytes
        }

        $uploadBase = ($rel.upload_url -replace '\{\?name,label\}$', '')
        Invoke-RestMethod -Method Post -Uri "${uploadBase}?name=$apkFileName" -Headers $headers -ContentType "application/vnd.android.package-archive" -InFile $apkTarget | Out-Null
        Invoke-RestMethod -Method Post -Uri "${uploadBase}?name=version.json" -Headers $headers -ContentType "application/json" -InFile $versionFile | Out-Null
        Write-Output "=== ĐÃ PHÁT HÀNH: $($rel.html_url) ==="
    }
} finally {
    Pop-Location
}
