# AGENTS.md — Tiểu Thư Viện (`D:\TieuThuVien`)

## 1. Tổng quan dự án
- **Tên ứng dụng:** Tiểu Thư Viện — ứng dụng đọc truyện & sách đa định dạng, song ngữ AI, TTS và PDF OCR **Local-First 100%**.
- **Stack:** Vanilla HTML/CSS/JS (PWA, Mobile-First `100dvh`) + Python 3.13 stdlib backend nhẹ (`server.py`, phục vụ `edge-tts` & `RapidOCR` theo nhu cầu).
- **Engine hiện tại (Đợt 1 & 2):** `foliate-js` (EPUB/MOBI/AZW3/FB2), `pdf.js` (PDF text + polyfill WebView cũ), `RapidOCR` / `tesseract.js` (PDF scan OCR), `edge-tts` / `Web Speech API` (TTS), BYOK đa nguồn + Glossary 2 tầng (`js/glossary.js`), đọc song song 2 cột (`>=768px`), từ điển Hán-Việt offline nạp lười (`data/hanviet-core.json` — 9.466 chữ, Unicode License v3, `ttv-dict-v1`) + API miễn phí (`js/dict.js`), truyện tranh CBZ/CBR (`js/comic.js`, `/api/cbr` qua `7z`/`unrar`/`bsdtar`), DOCX thuần JS (`js/docx.js`), `ttv-db v2`, backup JSON v2 (`js/backup.js`).
- **Thiết kế:** `Warm Folio` (`stringers.io`, Sáng giấy ấm / Sepia / Tối OLED) tại `styles/tokens.css`, kết hợp 5 linh kiện `lucian-uxui` (`#476`, `#218`, `#220`, `#058`, `#219`, giấy phép MIT).

## 2. Quy chuẩn phát triển & RAM 8 GB
- **Không** dùng bundler nặng (`webpack`/`next.js`/`electron`). Giữ tệp gọn, module ES thuần.
- Mọi màu sắc, bo góc, font, bóng đổ lấy từ `styles/tokens.css`; **không** rải mã hex lẻ khắp file.
- Font tiếng Việt rõ dấu: `Be Vietnam Pro` (UI) + `Lora` (nội dung đọc) với fallback hệ thống đẹp khi offline.
- Tối ưu `prefers-reduced-motion: reduce` và hiển thị tốt trên màn dọc `375px` (`100dvh`).
- Tôn trọng Quy trình 4 Bước: hoàn thành từng bước trong `docs/specs/01-mvp.md` → kiểm tra cú pháp/localhost → **dừng chờ duyệt** trước khi sang bước kế.

## 3. Bảo mật & Quyền riêng tư (Luật 91/2025/QH15)
- **Zero-PII / Local-First:** Không gửi dữ liệu đọc/sách lên server bên thứ ba ngoài API dịch/TTS do chính người dùng kích hoạt.
- API key dịch thuật (BYOK) chỉ lưu trong `localStorage` máy người dùng; **cấm** hardcode khóa bí mật hoặc xuất kèm vào bản sao lưu mặc định.
- **Git:** Không commit thư mục sách cá nhân (`books_local/`, `private_data/`), cache OCR/TTS hay file `.env`. Không tự `git push` khi chưa có lệnh rõ.
