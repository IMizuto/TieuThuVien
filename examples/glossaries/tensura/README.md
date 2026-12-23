# Tensura · Glossary Nhật → Việt

Chọn **một** tệp cho Tiểu Thư Viện. Với người đang đọc lần đầu, ưu tiên bản trung tính.

| Tệp JSON | Số mục | Dùng khi |
|---|---:|---|
| [Tensura-JA-VI-trung-tinh.json](https://github.com/IMizuto/TieuThuVien/raw/refs/heads/codex/translation-memory/examples/glossaries/tensura/Tensura-JA-VI-trung-tinh.json) | 1.401 | Muốn giảm gợi ý về quan hệ, danh hiệu và diễn biến sau này. |
| [Tensura-JA-VI.json](https://github.com/IMizuto/TieuThuVien/raw/refs/heads/codex/translation-memory/examples/glossaries/tensura/Tensura-JA-VI.json) | 1.401 | Cần ghi chú chi tiết hơn và chấp nhận có thể thấy tình tiết về sau. |
| [Tensura-JA-VI-bo-sung.json](https://github.com/IMizuto/TieuThuVien/raw/refs/heads/codex/translation-memory/examples/glossaries/tensura/Tensura-JA-VI-bo-sung.json) | 1.359 | Đã có đúng 42 mục ban đầu và chỉ muốn thêm các mục còn lại. |

## Cách dùng

1. Tải tệp về máy. Nếu trình duyệt hiển thị nội dung JSON, mở tệp trên GitHub rồi chọn **Download raw file**.
2. Sao lưu glossary hiện có. Trong Tiểu Thư Viện, mở sách thuộc bộ Tensura, vào **Glossary**, chọn phạm vi **Bộ** và nhập tệp JSON.
3. Kiểm tra `リムル` → `Rimuru`. Các mục trùng có thể bị ghi đè khi nhập. Không nhập cả ba tệp chồng lên nhau.

## Lưu ý cho người kiểm thử

- Định dạng `tieu-thu-vien-glossary`, phiên bản 2, UTF-8, phạm vi `series`. Đây là dữ liệu nhập tùy chọn. Ứng dụng không tự tải các tệp này.
- Hai bản 1.401 mục dùng chung tên dịch và 702 bí danh, khác nhau ở 624 ghi chú. Bản trung tính vẫn có thể tiết lộ tình tiết qua tên và bí danh.
- Nếu cần kiểm tra cấu trúc, dùng các hàm `parseGlossaryJson` và `filterRelevantGlossary` trong `js/glossary.js`.
