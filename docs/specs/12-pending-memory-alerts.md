# Spec: Tiểu Thư Viện — Thông báo đề xuất thay đổi xưng hô chờ duyệt

- **Mục tiêu:** Báo rõ và kịp thời cho người đọc mỗi khi AI tạo đề xuất thay đổi xưng hô / quan hệ chờ duyệt (`storyMemory`, `kind: 'event'`, `pending: true`) mà không gây spam hay bỏ sót.
- **Phạm vi:** Badge đếm số đề xuất chờ duyệt của **chương đang mở** trên nút **`Dịch`** (`#btn-hud-translate`) và nút **`Bộ nhớ truyện`** (`#btn-tr-memory`); toast gộp có nút **`Xem & duyệt`** sau mỗi lượt dịch phát sinh đề xuất mới; tự mở danh sách duyệt và nhắc thêm nếu còn đề xuất ở chương khác trong hộp thoại `#story-memory`.
- **Ngoài phạm vi đợt này:** Hệ thống thông báo toàn app (OCR/WebDAV/Android `POST_NOTIFICATIONS`), tự tách trường `self`/`call` từ AI (`translate.js` giữ nguyên `{ from, to, text, start, evidence }`), nâng `ttv-db` lên `v7`.
- **Ràng buộc kỹ thuật:** Vanilla ES module thuần, `ttv-db v6`, giao diện `Warm Folio` (`styles/tokens.css`, 0 hex lạc), Mobile-First `375px` (`100dvh`), `prefers-reduced-motion`, Zero-PII **Luật 91/2025/QH15** (chỉ lưu cục bộ trong `storyMemory`, không gửi ra ngoài).

## Quyết định thiết kế đã chốt
1. **Phạm vi đếm badge:** Đếm đề xuất chờ duyệt chưa xóa (`kind === 'event' && pending && !deleted`) thuộc **chương đang mở** cho badge trên `#btn-hud-translate` và `#btn-tr-memory`. Trong `#story-memory`, hiển thị thêm dòng nhắc nếu còn đề xuất chờ duyệt ở các chương khác.
2. **Chống spam:** Gộp toàn bộ đề xuất mới phát sinh trong 1 lượt dịch (vùng đang xem / cả chương / PDF) thành **1 toast duy nhất** kèm nút hành động **`Xem & duyệt`**.
3. **Tự mở danh sách:** Khi mở `#story-memory` không từ đoạn văn chọn cụ thể (hoặc từ nút `Xem & duyệt`) và chương có `pending > 0`, tự mở `<details id="mem-list-wrap">` để đề xuất hiện ngay trước mắt.

## Bảng bước & Tiêu chí nghiệm thu

| Bước | Đầu việc | Tệp dự kiến | Tiêu chí đạt (Verify) | Trạng thái |
| :-: | :--- | :--- | :--- | :---: |
| **12.1** | **Lõi báo sự kiện & tự mở danh sách duyệt:** Thêm `countPendingMemory()` và gắn `memory.pending` (`chapter`, `other`, `otherLabels`) trong `readTimeline()`; `write()` trả về bản ghi đã lưu và gọi `onSuggestionSaved(saved)` khi có đề xuất mới. Thêm `showToastAction()` trong `app.js` (tái dùng `.toast-undo`). Trong `memory-panel.js`: tự mở `#mem-list-wrap` khi có `pending > 0`, nhắc đề xuất ở chương khác, gọi `onChanged?.(memory)` sau khi duyệt/bỏ qua/hoàn tác. | `js/memory-store.js`, `js/memory-panel.js`, `app.js`, `tests/memory-storage.test.mjs` | Unit test Node xác nhận `onSuggestionSaved` chỉ bắn khi ghi mới (không bắn khi trùng `slot`, `abort` hoặc đổi chương) và `countPendingMemory()` tách đúng chương hiện tại vs chương khác. | `[x]` |
| **12.2** | **Badge chờ duyệt & toast gộp ở trình đọc:** Truyền `onToastAction` qua `app.js` → `reader.js` → `bilingual.js`. Gắn badge số (`#hud-tr-pending-badge`, `#tr-memory-pending-badge`) trên `#btn-hud-translate` và `#btn-tr-memory`. Làm mới badge khi mở chương, đổi ngôn ngữ đích, kết thúc dịch, đóng `#story-memory`. Gộp toast *"AI đề xuất N thay đổi xưng hô chờ duyệt"* + nút **`Xem & duyệt`** (hỗ trợ `focusPending: true`). Cập nhật `sw.js` lên `ttv-shell-v47`. | `index.html`, `styles/reader.css`, `styles/bilingual.css`, `app.js`, `js/reader.js`, `js/bilingual.js`, `sw.js` | `fast_check` (`js-syntax`, `sw-audit`) xanh, 0 hex lạc, bố cục `375px` gọn gàng (Light/Sepia/Dark). | `[x]` |
| **12.3** | **Kiểm chứng & Nghiệm thu:** Chạy toàn bộ test Node + `fast_check`, kiểm tra localhost (`HTTP 200`), Privacy Gate Luật 91/2025/QH15, `verify-evidence` → `step-review`, tick `Converge [x]`. | `docs/specs/12-pending-memory-alerts.md`, `AGENTS.md` | 100% test & `fast_check` pass; không rò PII/key; chờ lệnh rõ mới `git commit`/`git push`. | `[x]` |

## Đối chiếu lệch (Converge khi hoàn tất)
- [x] Mọi mục tiêu & ràng buộc đã khớp code thực tế (badge `#hud-tr-pending-badge` & `#tr-memory-pending-badge`, toast gộp `Xem & duyệt` qua `onToastAction`, tự mở `#mem-list-wrap` khi có đề xuất chờ duyệt, `sw.js = ttv-shell-v47`, 0 hex lạc, Zero-PII).
- [x] Các điểm lệch / giới hạn chưa kiểm chứng trên thiết bị thật đã ghi rõ: **chưa kiểm chứng thủ công** giao diện badge/toast trên trình duyệt thực tế (`375px`, Light/Sepia/Dark) và chưa đồng bộ/build lại Android APK (`v1.2.4` vẫn ở `ttv-shell-v46` cho tới khi phát hành bản mới). Đã tách phần Global RPM Pacer sang `docs/specs/13-rpm-pacer-fallback-inbox.md` để không trùng số.
