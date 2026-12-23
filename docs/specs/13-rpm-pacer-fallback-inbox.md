# Spec: Tiểu Thư Viện — Đợt 13 (Global RPM Pacer & Fallback 429 Thông Minh)

- **Mục tiêu:** Sửa dứt điểm lỗi chạm trần `HTTP 429` / `17 / 15 RPM` dù đã đặt `batchDelayMs = 8000` (như phát hiện thực tế trên `v1.2.4`), tối ưu chuỗi fallback Gemini miễn phí (`gemini-3.1-flash-lite`), và hiển thị rõ `model` + mã HTTP khi lỗi.
- **Nền hiện tại:** `master` tại `e4f0602` + Đợt 12 (`12-pending-memory-alerts.md`, `ttv-db v6`, `sw.js = ttv-shell-v47`). *(Phần huy hiệu nhắc đề xuất `Chờ duyệt` đã hoàn tất ở Đợt 12.)*
- **Phạm vi / Không làm:** Chỉ tối ưu tầng điều phối request LLM (`js/translate.js`) và thông báo lỗi trên trình đọc (`js/bilingual.js`, `app.js`). **Không** đổi schema `ttv-db v6`, **không** tự phát hành APK/OTA khi chưa có lệnh rõ. **Tùy chọn để sau:** adapter JSON-text không `responseSchema` cho `Gemma 4 31B/26B` (`16K TPM / 14.4K RPD`) nếu cần thêm sau khi đo thực tế.
- **Ràng buộc kỹ thuật:** Vanilla ES module thuần, 100% token `styles/tokens.css` (0 hex lạc), Mobile-First `375px`, RAM `8 GB`, Zero-PII **Luật 91/2025/QH15** (tuyệt đối không log API key hoặc nội dung sách).

## Chẩn đoán gốc đã xác minh trên `e4f0602`
1. **`batchDelayMs` không áp dụng toàn cục:** [js/translate.js:2108](file:///d:/TieuThuVien/js/translate.js#L2108) chỉ chờ giữa các lô `cIdx > 0` trong **cùng 1 lệnh** `translateBatch()`, không chặn các lệnh `translateBatch` (dịch vùng khi cuộn), `translateText` (đoạn chọn), `explainTermWithAI` chạy sát/song song ở `0ms`.
2. **Retry `2s → 4s → 8s` phớt lờ `batchDelayMs`:** [js/translate.js:307](file:///d:/TieuThuVien/js/translate.js#L307) & [js/translate.js:1255](file:///d:/TieuThuVien/js/translate.js#L1255) bắn lại 3 lần trên đúng model vừa dính `429`, rồi chuyển sang `gemini-3.6-flash` ở `0ms` → đẩy `3.5 Flash Lite` lên **`17 / 15 RPM`**, `3.6 Flash` lên **`4 / 5 RPM`**.
3. **`callGemini` retry `0ms` khi `thinkingConfig` lỗi `400`:** [js/translate.js:1460](file:///d:/TieuThuVien/js/translate.js#L1460) gửi lại ngay lập tức (2 request trong `<1s`).
4. **Chuỗi fallback mặc định thiếu model cùng hạng:** `gemini-3.1-flash-lite` (`15 RPM / 250K TPM / 500 RPD`, đang còn nguyên lượt) chưa có trong `DEFAULT_FALLBACK_MODELS.gemini`.

## Bảng bước & Tiêu chí nghiệm thu

| Bước | Đầu việc | Tệp dự kiến | Tiêu chí đạt (Verify) | Trạng thái |
| :-: | :--- | :--- | :--- | :---: |
| **13.1** | **Global FIFO Pacer + Chặn `429` thông minh:** Thêm hàng đợi `acquireLlmSlot(key, delayMs, signal)` giữ `lastLlmRequestAt` toàn cục (theo `provider` / `model`) cho mọi lệnh `invokeLLM()`, retry và sửa `thinkingConfig` (`400`) lẫn `hasLeftoverCjk()`; với `HTTP 429`, đặt cooldown `>= 60s` cho model đó (tránh gọi lại model vừa chạm trần) và **nhảy thẳng sang model fallback tiếp theo** (chỉ retry backoff `2s→4s→8s` cho `500/502/503/504`). | `js/translate.js` | Unit test giả lập chứng minh: đặt `batchDelayMs=8000` thì **mọi** request đồng thời (batch/segment/explain/retry) đều cách nhau `>= 8000ms`; dính `429` ở model 1 lập tức chuyển model 2 đúng 1 lần, không retry 3 lần trên model 1. | `[x]` |
| **13.2** | **Cập nhật fallback mặc định & báo lỗi rõ:** Kiểm chứng mã API thực tế trên AI Studio cho `gemini-3.1-flash-lite` (và `-preview` nếu có), cập nhật `DEFAULT_FALLBACK_MODELS.gemini` = `['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash']` (tự bảo toàn danh sách tùy chỉnh người dùng đã lưu nếu hợp lệ); hiển thị rõ `model` + mã HTTP (`429`/`400`/`404`) + hướng dẫn gọn (ví dụ chờ 60s) trên toast lỗi. | `js/translate.js`, `js/bilingual.js`, `index.html`, `tests/test_translate_migration.mjs` | Test migration xác nhận chuỗi fallback mới hợp lệ & không ghi đè key/cấu hình riêng; toast lỗi nêu rõ tên model + status HTTP, 0 rò API key. | `[x]` |
| **13.3** | **Kiểm thử, Bump SW & Nghiệm thu Đợt 13:** Thêm `tests/test_rpm_pacer.mjs`, chạy toàn bộ JS/Python unit tests + `fast_check` (`js-syntax`, `py-compile`, `sw-audit`), Privacy Gate **Luật 91/2025/QH15**, bump `sw.js` (`ttv-shell-v48`), tick `Converge [x]`; chờ lệnh người dùng mới `sync-www.ps1` / commit / push / release `v1.2.5 (code 9)`. | `tests/test_rpm_pacer.mjs`, `sw.js`, `AGENTS.md`, `docs/specs/13-rpm-pacer-fallback-inbox.md` | 100% test & `fast_check` xanh, 0 rò PII/key, sẵn sàng phát hành `v1.2.5`. | `[x]` |

## Ghi chú mở chat mới
- Đọc tệp này đầu tiên (`docs/specs/13-rpm-pacer-fallback-inbox.md`) và làm tuần tự **Bước 13.1 → 13.3** (dừng chờ duyệt sau mỗi bước theo Quy trình 4 Bước).
- Trước khi khóa cứng tên model `gemini-3.1-flash-lite` ở Bước 13.2, xác nhận lại mã API thật trên Google AI Studio (tránh `404`).

## Đối chiếu lệch (Converge khi hoàn tất)
- [x] Mọi mục tiêu & ràng buộc đã khớp code thực tế (Global FIFO Pacer phủ toàn bộ HTTP LLM calls kể cả `thinkingConfig`/`jsonMode` retry & CJK repair, `HTTP 429` cooldown `>= 60s` nhảy thẳng fallback, xác minh mã API GA `gemini-3.1-flash-lite` & auto-migrate `-preview`, `formatTranslateErrorMessage` che bí mật + hiện rõ `model`/HTTP/hướng dẫn, `sw.js = ttv-shell-v48`, 0 rò PII/key).
- [x] Các điểm lệch phát sinh / chưa kiểm chứng đã ghi rõ: **chưa** kiểm chứng thực tế với khóa Google AI Studio thật (chạm trần `429` live) và **chưa** chạy `sync-www.ps1` / `git commit` / `git push` / build phát hành APK `v1.2.5 (code 9)` (chờ lệnh rõ từ người dùng). Bonus: áp dụng pacer cả cho retry `jsonMode` ở `callOpenAICompat` và thêm `fallbackModelsVersion: 2` để nâng cấp 1 lần default fallback cũ mà vẫn bảo toàn tuyệt đối tùy chỉnh người dùng.
