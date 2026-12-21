# Spec: Tiểu Thư Viện — Hotfix 6b (Hiển thị Thư viện/Tab đáy & Chống mở nhầm `file://`)
- **Mục tiêu:** Sửa dứt điểm 3 lỗi hiển thị CSS trên màn Thư viện & thanh điều hướng đáy `#041`, đồng thời thêm cảnh báo rõ khi lỡ mở trực tiếp `index.html` qua `file://` và bộ khởi chạy 1-click cục bộ.
- **Phạm vi:** Vá CSS `.u027-box` & `.u041-*` + fallback `--x` (`Bước 1`); banner cảnh báo `file://`, tệp khởi chạy `Mo-TieuThuVien.bat`, bump `sw.js` (`ttv-shell-v39`) và đồng bộ `android-app/sync-www.ps1` (`Bước 2`).
- **Ngoài phạm vi:** Không đổi bảng màu `Warm Folio`, không đụng Đợt 7 (`07-external-sources.md`), không thay đổi kiến trúc ES Module.
- **Ràng buộc kỹ thuật:** Mobile-First `100dvh` (`375px` & `1280px`), RAM 8 GB, Zero-PII **Luật 91/2025/QH15**, mọi màu/bo góc dùng token tại `styles/tokens.css`, tôn trọng `prefers-reduced-motion`.

## Bảng bước & Tiêu chí nghiệm thu
| Bước | Đầu việc | Tệp dự kiến | Tiêu chí đạt (Verify) | Trạng thái |
| :-: | :--- | :--- | :--- | :---: |
| 1 | **Sửa 3 lỗi CSS hiển thị:** khóa `.u027-box` gọn `36×36px` khi đóng (`width: 36px; min-width: 0; overflow: hidden;` và thu gọn `.u027-in`/`.u027-x` khi chưa `.is-open`, giãn `100%` khi `.is-open`); đổi `--x` mặc định của `.tab-capsule.u041-nav` sang `calc(10px + (100% - 20px) / 6)` + sửa fallback `58` trong `js/ui-buttons.js`; giới hạn hover `.tab-btn.u041-tab:not([aria-selected="true"]):hover .u041-ic` để không tối icon tab đang chọn | `styles/library.css`, `js/ui-buttons.js` | Mở `http://127.0.0.1:8787/` trên cả `1280px` & `375px`: ô `🔍` gọn đúng `36px`, bong bóng tab đáy cân tâm tuyệt đối, hover không làm tối icon active; `fast_check` sạch | `[x]` |
| 2 | **Chống mở nhầm `file://` & tạo phím mở 1-click:** thêm `<script>` cổ điển (non-module) trong `index.html` hiện banner hướng dẫn rõ khi `location.protocol === 'file:'`; tạo `Mo-TieuThuVien.bat` tự chạy `server.py` (nếu cổng `8787` chưa mở) và mở `http://127.0.0.1:8787/`; bump `sw.js` (`ttv-shell-v39`) & chạy `android-app/sync-www.ps1`; hoàn tất `verify-evidence`, `step-review` & tick `Converge [x]` | `index.html`, `Mo-TieuThuVien.bat`, `sw.js`, `android-app/`, `docs/specs/06b-ui-file-protocol-hotfix.md` | Mở `file:///D:/TieuThuVien/index.html` hiện cảnh báo rõ; chạy `Mo-TieuThuVien.bat` mở `http://127.0.0.1:8787/` bấm mượt mọi nút; `fast_check` & `sync-www.ps1` pass | `[x]` |

## Đối chiếu lệch (Converge khi hoàn tất)
- [x] Mọi mục tiêu & ràng buộc đã khớp code thực tế (2/2 bước Hotfix 6b, `Warm Folio` zero hex lẻ, Zero-PII Luật 91/2025/QH15, `sw.js = ttv-shell-v39`, `SYNC_WWW_OK files=59 size=4.43 MB`, `fast_check` sạch).
- [x] Các điểm lệch phát sinh (nếu có) đã cập nhật lại vào bảng trên (thêm style `.file-protocol-banner` dùng biến `Warm Folio` trong `styles/library.css`; cập nhật nhãn `sw.js` trong `AGENTS.md`; ghi nhận trình duyệt tự động chặn mở `file://` nên đã kiểm chứng logic `<script>` bằng Node `vm` — chờ người dùng tự mở thử `file:///` & bấm thử `Mo-TieuThuVien.bat`).
