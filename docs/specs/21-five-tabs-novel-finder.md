# Spec (Nháp khung): Tiểu Thư Viện — Đợt 21 (5 Tab Độc Lập & Tìm/Tải Truyện Gốc TXT)
- **Mục tiêu:** Gỡ bỏ hoàn toàn UI MangaDex & xem nguồn web online (vẫn giữ mở được sách cũ đã lưu trong Thư viện), tách thanh điều hướng đáy thành **5 tab độc lập** (`Thư viện · Xưởng Sách · Tìm truyện · Đang đọc · Cài đặt`), xây tab **Tìm truyện** 3 bước (gợi ý tên gốc Trung/Nhật/Anh → tìm nguồn tải `.txt`/`.zip`/`.epub` + dán URL trực tiếp, báo rõ kèm nút mở trình duyệt khi gặp Cloudflare/CAPTCHA → tự giải nén `.zip` / nhận bảng mã `GB18030`/`UTF-8` & đóng gói EPUB 3 sạch thêm thẳng vào Thư viện kèm nút phụ *"Mở trong Xưởng Sách"*), áp dụng 5 linh kiện Lucian đã chọn (`#041`, `#034`, `#004`, `#032`, `#454`) giữ vỏ **Warm Folio**.
- **Phạm vi / Không làm:** Không vượt CAPTCHA/Cloudflare/auth wall; không gửi dữ liệu đọc lên server; chỉ kích hoạt tìm kiếm/tải khi người dùng bấm rõ ràng.
- **Linh kiện Lucian đã chốt:**
  - Thanh điều hướng 5 tab đáy: **`#041 Notched bottom tab bar`**
  - Tìm truyện & gợi ý tên gốc: **`#034 Airport autocomplete`**
  - Nút tải TXT & bước đóng gói: **`#004 Progress download button`**
  - Khu kéo-thả tệp (Xưởng Sách): **`#032 Drag-and-drop upload`**
  - Tiến độ Dịch hàng loạt: **`#454 Agent task steps`**
- **Ràng buộc kỹ thuật:** Vanilla ES modules không bundler, RAM 8 GB, Mobile-First `375px` (`100dvh`), tuân thủ Zero-PII Luật 91/2025/QH15.

## Bảng bước dự kiến (chốt chi tiết khi bắt đầu Đợt 21)
| Bước | Đầu việc | Tệp dự kiến | Tiêu chí đạt (Verify) | Trạng thái |
| :-: | :--- | :--- | :--- | :---: |
| **21.1** | **Tách 5 tab đáy (`#041`) & gỡ UI MangaDex:** Tách `#view-studio` và `#view-finder` độc lập khỏi `#view-explore`, gỡ UI MangaDex khỏi tab mới (giữ mở được sách cũ trong Thư viện). | `index.html`, `styles/*`, `app.js` | 5 tab hiển thị chuẩn ở `375px` & desktop, không lỗi chuyển tab/mở sách cũ. | `[ ]` |
| **21.2** | **Gợi ý tên gốc (`#034`) & Tìm nguồn tải TXT/ZIP/EPUB:** Nhập tên Việt/gốc → AI/tra cứu gợi ý tên gốc (Trung/Nhật/Anh) → tìm nguồn tải `"<tên gốc>" txt` + ô dán URL trực tiếp, báo rõ & nút mở trình duyệt khi bị chặn. | `js/novel-finder.js`, `js/novel-finder-ui.js`, `server.py`, `NativeHttpBridge.kt`, `tests/*` | Unit test chuẩn hóa truy vấn/phát hiện chặn pass, zero-log HTTPS-only chống SSRF. | `[ ]` |
| **21.3** | **Tải, giải nén `.zip`, nhận bảng mã & đóng gói nhanh EPUB 3 (`#004`):** Tải `.txt`/`.zip`/`.epub` an toàn (trần kích thước), tự giải nén/nhận `GB18030`/`UTF-8`, đóng gói EPUB 3 thêm thẳng Thư viện kèm nút *"Mở trong Xưởng Sách"*. | `js/novel-finder.js`, `js/book-studio.js`, `js/epub-export.js`, `tests/*` | Unit test giải mã & đóng gói pass; mở lại EPUB vừa thêm đọc đúng chương. | `[ ]` |
| **21.4** | **Nâng cấp UI Xưởng Sách (`#032`, `#454`) & Nghiệm thu Đợt 21:** Áp dụng `#032` cho khu kéo-thả tệp và `#454` cho tiến độ Dịch hàng loạt; chạy full test + `ui-audit` + Cổng Commit + đồng bộ Android. | `index.html`, `js/book-studio-ui.js`, `styles/*`, `sw.js`, `AGENTS.md` | Toàn bộ test xanh, `ui-audit` sạch, `WWW_SYNC_DIFFS = 0`. | `[ ]` |

## Đối chiếu lệch (Converge khi hoàn tất)
- [ ] Mọi mục tiêu & ràng buộc đã khớp code thực tế.
- [ ] Các điểm lệch phát sinh (nếu có) đã cập nhật lại vào bảng trên.
