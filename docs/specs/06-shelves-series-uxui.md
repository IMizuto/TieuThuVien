# Spec: Tiểu Thư Viện — Đợt 6 (Kệ sách 2 lớp, Gom Bộ truyện & UX/UI vBook)
- **Mục tiêu:** Xây dựng hệ thống Kệ sách 2 lớp + Gom Bộ truyện dùng chung Glossary và đại tu UX/UI màn hình Thư viện theo mật độ gọn chuẩn vBook trên nền `Warm Folio` (Sáng/Sepia/Tối OLED).
- **Phạm vi Đợt 6:** Nền dữ liệu Kệ sách & Bộ truyện (`Bước 6.1`) + Đại tu UX/UI Thư viện kiểu vBook (`Bước 6.2`) + Màn Chi tiết Sách/Bộ truyện & tự gợi ý gom tập (`Bước 6.3`) + Kiểm định UI & nghiệm thu Đợt 6 (`Bước 6.4`).
- **Ngoài phạm vi:** Đổi bảng màu thương hiệu khỏi `Warm Folio`, thêm chế độ E-Ink/Glass mới, kết nối nguồn truyện online (Đợt 7).
- **Ràng buộc kỹ thuật:** Mobile-First `100dvh`, màn dọc `375px`, RAM 8 GB, Zero-PII **Luật 91/2025/QH15**, mọi màu/font/bo góc dùng biến tại `styles/tokens.css`, tôn trọng `prefers-reduced-motion`.
- **UI/UX:** `Warm Folio` × bố cục gọn kiểu vBook (dải Đọc tiếp gọn, lưới bìa 3 cột tỷ lệ 2:3 có badge tiến độ & số tập, chuyển nhanh Lưới ↔ Danh sách).

## Bảng bước & Tiêu chí nghiệm thu
| Bước | Đầu việc | Tệp dự kiến | Tiêu chí đạt (Verify) | Trạng thái |
| :-: | :--- | :--- | :--- | :---: |
| 6.1 | **Nền dữ liệu Kệ sách & Bộ truyện:** Mở rộng schema `shelves`, `series` và trường `shelfIds`, `seriesId`, `volumeOrder`, `favorite`, `status` trên `books`; nâng Glossary lên 3 tầng (`Global *` → `Series` → `Book`); cập nhật `smartMergeSyncData` & Backup JSON tương thích ngược | `js/db.js`, `js/glossary.js`, `js/backup.js`, `js/webdav.js` | Nâng cấp DB không mất sách/tiến độ/glossary cũ; test merge/backup/restore bảo toàn kệ & bộ truyện | `[ ]` |
| 6.2 | **Đại tu UX/UI Thư viện kiểu vBook:** Thu gọn dải Đọc tiếp trên đầu, thanh tab Kệ sách ngang (*Tất cả · Đang đọc · Yêu thích · Đã xong* + kệ tự tạo), thanh tìm kiếm & sắp xếp, lưới bìa 3 cột tỷ lệ 2:3 có badge tiến độ & số tập (chuyển nhanh Lưới ↔ Danh sách), chế độ nhấn giữ chọn nhiều sách (Gom bộ / Chuyển kệ / Yêu thích / Xóa có Hoàn tác) | `index.html`, `styles/app.css`, `js/library.js`, `app.js` | Hiển thị sạch ở `375px` và desktop; lọc kệ/tìm kiếm/chọn nhiều sách mượt không giật | `[ ]` |
| 6.3 | **Màn Chi tiết Sách/Bộ truyện & Tự gợi ý gom tập:** Tự gợi ý gom nhiều tập theo tên (`Tập/Vol/Book/Ch #`), màn Chi tiết Bộ truyện (bìa bộ, tác giả, trạng thái, nút *Đọc tiếp tập đang dở*, kéo sắp thứ tự tập, sửa metadata & đổi ảnh bìa, nút mở Glossary chung của bộ) | `js/library.js`, `js/covers.js`, `index.html`, `styles/app.css` | Gợi ý gom đúng tập cùng bộ; đổi thứ tự tập & mở Glossary chung hoạt động đúng | `[ ]` |
| 6.4 | **Kiểm định UI & Nghiệm thu Đợt 6:** Chạy `ui-audit`, `fast_check`, `verify-evidence`, `step-review`, kiểm tra màn dọc `375px`, `prefers-reduced-motion`, đối chiếu `Warm Folio`, bump `sw.js`, sync `android-app/sync-www.ps1`, cập nhật `AGENTS.md` và tick `Converge [x]` | `sw.js`, `android-app/`, `AGENTS.md`, `docs/specs/06-shelves-series-uxui.md` | Không lỗi truy cập/CSS vỡ ở `375px`, `fast_check` sạch, `sync-www.ps1` xong | `[ ]` |

## Đối chiếu lệch (Converge khi hoàn tất)
- [ ] Mọi mục tiêu & ràng buộc đã khớp code thực tế.
- [ ] Các điểm lệch phát sinh (nếu có) đã cập nhật lại vào bảng trên.
