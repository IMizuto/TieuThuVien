# Spec: Tiểu Thư Viện — Đợt 1 (MVP)
- **Mục tiêu:** Ứng dụng đọc truyện Web/PWA Local-First (`Warm Folio`) hỗ trợ đa định dạng (gồm PDF ảnh/scan OCR), dịch AI song ngữ có cache và TTS Hybrid, chạy nhẹ trên máy 8 GB RAM và sẵn sàng bọc APK Android ở Đợt 2.
- **Phạm vi Đợt 1:** Khung `Warm Folio` (Sáng/Sepia/Tối OLED) + `foliate-js`/`pdf.js` + Dịch AI BYOK/miễn phí (xen kẽ/chạm câu/cache `IndexedDB`) + TTS Hybrid (`edge-tts`/Web Speech) + PDF OCR Hybrid (`RapidOCR`/`tesseract.js`) + Sao lưu JSON.
- **Ngoài phạm vi (chuyển Đợt 2):** Đọc song song 2 cột nâng cao, CBZ/CBR/DOCX chuyên sâu, từ điển Hán-Việt/glossary tên riêng, xuất EPUB song ngữ, đồng bộ WebDAV, đóng gói APK Android.
- **Ràng buộc kỹ thuật:** Vanilla HTML/CSS/JS + Python 3.13 stdlib; Zero-PII/BYOK (Luật 91/2025/QH15); RAM 8 GB (không nạp nguyên sách/model nặng); `100dvh`, `375px`, `prefers-reduced-motion`.
- **UI/UX:** `Warm Folio` (`stringers.io`, `#F5EFE1` / `#FBF6EC` / `#2F5D46`) + linh kiện `lucian-uxui` (MIT): nền tảng `#476` (đọc to theo từ), `#218` (mini player nổi), `#220` (popup bôi đen), `#058` (vòng tiến độ), `#219` (chuyển theme lan tròn); nút bổ sung đã chốt: `#010` (split action Thêm sách), `#007` (play–pause morph), `#012` (bookmark ribbon), `#004` (nút tải tiến độ), `#003` (giữ để xóa), `#450` (cuộn lên đầu + vòng tiến độ), `#416` (tab/theme jelly).

## Bảng bước & Tiêu chí nghiệm thu
| Bước | Đầu việc | Tệp dự kiến | Tiêu chí đạt (Verify) | Trạng thái |
| :-: | :--- | :--- | :--- | :---: |
| 1 | Khung dự án, `AGENTS.md`, `.gitignore`, `git init`, `tokens.css` (`Warm Folio` + `--ux-*`), PWA shell, `server.py` | `AGENTS.md`, `index.html`, `styles/tokens.css`, `styles/app.css`, `app.js`, `server.py`, `manifest.webmanifest`, `sw.js` | `localhost:8787` chạy OK, `/api/health` trả JSON, chuyển 3 theme mượt, 0 lỗi Console | `[x]` |
| 2 | Tích hợp `foliate-js` + `pdf.js` đọc EPUB/MOBI/AZW3/FB2/TXT/HTML/PDF text + lưu thư viện & tiến độ `IndexedDB` + nút `#010`, `#003`, `#012`, `#450`, `#416` | `js/db.js`, `js/library.js`, `js/reader.js`, `vendor/*` | Mở thật file EPUB/TXT/PDF, reload giữ nguyên vị trí đọc | `[x]` |
| 3 | Dịch AI song ngữ (xen kẽ + chạm câu `#220`) đa nguồn BYOK/miễn phí + cache `IndexedDB` | `js/translate.js`, `js/bilingual.js`, `styles/bilingual.css` | Dịch đoạn & cả chương, reload không gọi lại API đã cache | `[x]` |
| 4 | TTS Hybrid (`edge-tts` qua `server.py` + fallback Web Speech) + `#476` highlight + `#218` mini player + `#007` play–pause | `server.py`, `js/tts.js`, `styles/tts.css` | Đọc Việt/Anh mượt, highlight khớp đoạn/từ, thu gọn mini player | `[x]` |
| 5 | PDF OCR Hybrid (tự nhận PDF scan → `RapidOCR` theo trang / fallback `tesseract.js`) + cache text OCR | `server.py`, `js/ocr.js` | OCR 1 trang PDF ảnh/scan ra chữ để dịch & TTS được | `[x]` |
| 6 | Sao lưu/Khôi phục JSON (không kèm API key mặc định, nút `#004`) + `verify-evidence` + `ui-audit` + `step-review` | `js/backup.js`, `index.html` | Xuất/Nhập khôi phục đúng tiến độ & cài đặt, `fast_check` sạch | `[x]` |

## Đối chiếu lệch (Converge khi hoàn tất)
- [x] Mọi mục tiêu & ràng buộc đã khớp code thực tế (6/6 bước Đợt 1 MVP, `Warm Folio`, đủ 12 linh kiện Lucian, Zero-PII Luật 91/2025/QH15).
- [x] Các điểm lệch phát sinh đã cập nhật/ghi chú (OCR dùng sẵn `tesseract.js` v5 cho tiếng Việt tốt nhất + API `RapidOCR` chờ cài thêm; `edge-tts` retry + `no-cache`/`ttv-shell-v19`).
