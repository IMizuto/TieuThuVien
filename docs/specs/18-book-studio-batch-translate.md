# Spec: Tiểu Thư Viện — Đợt 18 (Trạm Xưởng Sách & Dịch Hàng Loạt · Book Studio)
- **Mục tiêu:** Thay thế không gian Nguồn web chữ cũ trong tab Khám phá bằng **Trạm Xưởng Sách (Book Studio)** thuần Local-First gồm 2 công cụ cốt lõi: (1) đóng gói 1 hoặc nhiều tệp `.txt` thành EPUB chuẩn có mục lục sạch, và (2) **Hàng đợi Dịch hàng loạt nhiều chương / cả cuốn** có tạm dừng/tiếp tục và lưu tiến độ bền vững.
- **Phạm vi / Không làm:** Làm việc 100% trên dữ liệu sách cục bộ trong IndexedDB/tệp máy người dùng, tái dùng `js/epub-export.js`, `js/translate.js` (Global FIFO Pacer), `js/glossary.js` và `js/story-memory.js`. **Không** gửi dữ liệu ra ngoài ngoài API dịch BYOK do người dùng cấu hình, **không** chạy đồng thời nhiều luồng làm vượt quota 429 hoặc tràn RAM 8 GB.
- **Ràng buộc kỹ thuật:** Vanilla ES modules không bundler, RAM 8 GB (xử lý tuần tự từng chương, giải phóng DOM tạm ngay sau mỗi chương), Mobile-First `100dvh`, token `styles/tokens.css`, tuân thủ Zero-PII Luật 91/2025/QH15.

## Bảng bước & Tiêu chí nghiệm thu
| Bước | Đầu việc | Tệp dự kiến | Tiêu chí đạt (Verify) | Trạng thái |
| :-: | :--- | :--- | :--- | :---: |
| **18.1** | **Xưởng đóng gói TXT → EPUB (`js/book-studio.js`):** Cho chọn 1 hoặc nhiều tệp `.txt` (kéo sắp thứ tự), tự nhận bảng mã, tách chương theo quy tắc tùy chỉnh (xem trước & sửa tay tiêu đề mục lục), ghép ảnh bìa (tùy chọn) và đóng gói thành EPUB 3 chuẩn lưu thẳng vào Thư viện. | `js/book-studio.js`, `js/epub-export.js`, `index.html`, `styles/app.css`, `tests/test_book_studio.mjs` | Unit test tách chương/ghép nhiều TXT thành EPUB pass; mở lại EPUB vừa tạo nhảy đúng mọi chương. | `[ ]` |
| **18.2** | **Động cơ Hàng đợi Dịch cả cuốn (`js/batch-translate.js`):** Xây hàng đợi dịch tuần tự theo khoảng chương (VD: Chương 1 → 50) tái dùng Global FIFO Pacer, Glossary 3 tầng, Bộ nhớ AI tự học & tự dịch tiêu đề chương; hỗ trợ Tạm dừng / Tiếp tục / Hủy và lưu trạng thái hàng đợi vào IndexedDB để đóng app mở lại tiếp tục không mất phần đã dịch. | `js/batch-translate.js`, `js/translate.js`, `js/db.js`, `tests/test_batch_translate.mjs` | Unit test pause/resume/cancel, bỏ qua đoạn đã có cache, tự dừng an toàn khi gặp lỗi hạn mức. | `[ ]` |
| **18.3** | **Giao diện Book Studio & Tích hợp xuất EPUB 1 chạm:** Gắn giao diện gọn (dùng token `Warm Folio`) vào tab Khám phá bên cạnh MangaDex (hiển thị tiến độ chương/lô, ước lượng còn lại, log lỗi gọn, nút mở ngay Xuất EPUB bản dịch sau khi dịch xong). | `js/book-studio-ui.js`, `index.html`, `app.js`, `styles/app.css` | Kiểm thử UI `375px` & desktop + `ui-audit`, không giật lag trên 8 GB RAM. | `[ ]` |
| **18.4** | **Nghiệm thu Đợt 18 & Đồng bộ Android:** Chạy `fast_check`, toàn bộ unit test, bump `sw.js`, Cổng Commit (`verify-evidence` → `/ponytail-review` + `step-review`), đồng bộ `android-app` và tick `Converge [x]`. | `sw.js`, `AGENTS.md`, `docs/specs/18-book-studio-batch-translate.md` | Toàn bộ test xanh, sạch *Must fix*, hoàn tất Đợt 18. | `[ ]` |

## Đối chiếu lệch (Converge khi hoàn tất)
- [ ] Mọi mục tiêu & ràng buộc đã khớp code thực tế.
- [ ] Các điểm lệch phát sinh (nếu có) đã cập nhật lại vào bảng trên.
