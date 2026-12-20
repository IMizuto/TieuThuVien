# AGENTS.md — Tiểu Thư Viện (`D:\TieuThuVien`)

## 1. Tổng quan dự án
- **Tên ứng dụng:** Tiểu Thư Viện — ứng dụng đọc truyện & sách đa định dạng, song ngữ AI, TTS và PDF OCR **Local-First 100%**.
- **Stack:** Vanilla HTML/CSS/JS (PWA, Mobile-First `100dvh`) + Python 3.13 stdlib backend nhẹ (`server.py`, phục vụ `edge-tts` & `RapidOCR` theo nhu cầu) + shell Android APK thuần (`android-app/`, `WebViewAssetLoader`, `io.tieuthuvien.app`, không dùng Capacitor).
- **Engine hiện tại (Đợt 1, 2, 3 & 4):** `foliate-js` (EPUB/MOBI/AZW3/FB2), `pdf.js` (PDF text + polyfill WebView cũ), `RapidOCR` / `tesseract.js` (PDF scan OCR + hàng đợi nhiều trang `OcrQueue` tái dùng 1 worker duy nhất, `js/ocr.js`), `edge-tts` / `Web Speech API` (TTS), BYOK đa nguồn + Glossary 2 tầng (`js/glossary.js`), đọc song song 2 cột (`>=768px`), từ điển Hán-Việt offline nạp lười (`data/hanviet-core.json` — 9.466 chữ, Unicode License v3, `ttv-dict-v1`) + API miễn phí (`js/dict.js`), truyện tranh CBZ/CBR (`js/comic.js`, `/api/cbr` qua `7z`/`unrar`/`bsdtar`), DOCX thuần JS (`js/docx.js`), `ttv-db v2` + dấu vân tay sách `fingerprint` (`fp1`) & `smartMergeSyncData` (`js/db.js`), backup JSON v2 (`js/backup.js`), xuất EPUB 3 song ngữ thuần JS (`js/epub-export.js`, `CompressionStream` + fallback STORE), đồng bộ WebDAV Hybrid + tùy chọn E2EE `PBKDF2 + AES-256-GCM` (`js/webdav.js`, proxy cục bộ stateless zero-log `/api/webdav/proxy` chống SSRF loopback trên `server.py`), cầu nối Android Native (`js/android-bridge.js`, `TtvAndroidBridge.kt` lưu file SAF, `NativeTtsManager.kt` TTS offline + `onRangeStart`, `NativeWebDavClient.kt` HTTPS-only zero-log chống SSRF, `Updater.kt` tự cập nhật SHA-256 + xác thực chữ ký, script 1 lệnh `android-app/release-update.ps1`), `sw.js = ttv-shell-v34`.
- **Thiết kế:** `Warm Folio` (`stringers.io`, Sáng giấy ấm / Sepia / Tối OLED) tại `styles/tokens.css`, kết hợp 5 linh kiện `lucian-uxui` (`#476`, `#218`, `#220`, `#058`, `#219`, giấy phép MIT).

## 2. Quy chuẩn phát triển & RAM 8 GB
- **Không** dùng bundler nặng (`webpack`/`next.js`/`electron`). Giữ tệp gọn, module ES thuần.
- Mọi màu sắc, bo góc, font, bóng đổ lấy từ `styles/tokens.css`; **không** rải mã hex lẻ khắp file.
- Font tiếng Việt rõ dấu: `Be Vietnam Pro` (UI) + `Lora` (nội dung đọc) với fallback hệ thống đẹp khi offline.
- Tối ưu `prefers-reduced-motion: reduce` và hiển thị tốt trên màn dọc `375px` (`100dvh`).
- Tôn trọng Quy trình 4 Bước: hoàn thành từng bước trong `docs/specs/*.md` → kiểm tra cú pháp/localhost → **dừng chờ duyệt** trước khi sang bước kế.
- **Build Android trên máy 8 GB RAM:** Dùng `JAVA_HOME=D:\AndroidTools\jdk17`, `ANDROID_HOME=D:\AndroidTools\sdk`, luôn chạy Gradle kèm `--max-workers=1 --no-daemon`, giữ `-Xmx1024m` / `UseSerialGC` và tắt R8 mặc định (`-Papp.minify=true` chỉ bật trên máy mạnh).

## 3. Bảo mật & Quyền riêng tư (Luật 91/2025/QH15)
- **Zero-PII / Local-First:** Không gửi dữ liệu đọc/sách lên server bên thứ ba ngoài API dịch/TTS do chính người dùng kích hoạt.
- API key dịch thuật (BYOK) và cấu hình WebDAV (`ttv.webdavCfg`) chỉ lưu trong `localStorage` máy người dùng; **cấm** hardcode khóa bí mật hoặc xuất kèm vào bản sao lưu mặc định. Proxy `/api/webdav/proxy` trên `server.py` hoàn toàn stateless, tắt log URL/mật khẩu/nội dung và chặn SSRF loopback mặc định.
- **Git:** Không commit thư mục sách cá nhân (`books_local/`, `private_data/`), cache OCR/TTS hay file `.env`. Không tự `git push` khi chưa có lệnh rõ.
- **Android APK & Khóa ký:** Khóa ký `D:\AndroidTools\tieuthuvien-release.jks` và `android-app/signing.properties` tuyệt đối nằm ngoài Git (đã chặn bởi `.gitignore`, mất `.jks` sẽ không thể cài đè giữ dữ liệu). Giữ nguyên `allowBackup="false"`, `usesCleartextTraffic="false"`, zero-log 100% ở `NativeWebDavClient.kt` và chỉ tải bản cập nhật qua HTTPS từ máy chủ GitHub hợp lệ kèm xác thực `SHA-256` + chữ ký chứng chỉ.
