# Spec: Tiểu Thư Viện — Đợt 9 (Hotfix Gemini 3.5/3.6 + Cấu hình Model AI & Preset Văn phong 3 Tầng)
- **Mục tiêu:** Sửa triệt để lỗi dịch Gemini `HTTP 404` (`gemini-2.0-flash-lite` ngừng hoạt động) & cập nhật fallback đúng tài khoản thật (`Bước 9.0`), tối ưu tham số Free Tier theo Rate Limit thực tế (`Bước 9.0b`, tùy chọn), và cho phép gắn riêng **nguồn dịch/model AI, ngôn ngữ nguồn→đích, 6 preset thể loại và ghi chú văn phong (≤300 ký tự)** theo **kế thừa 3 tầng (`Sách → Bộ truyện → Mặc định toàn app`)** kèm **4 ô API key BYOK riêng biệt** trong Cài đặt.
- **Mốc Git gần nhất đã push & phát hành OTA:**
  - `31d6806` — `feat(library): series volume cover thumbnails, batch cover scan, sticky detail header & release v1.2.1 (code 5)` (GitHub Release `v1.2.1`, `versionCode 5`).
  - `8063cf9` — Đợt 8 (`v1.2.0`, `code 4`).
- **Thay đổi đang nằm trên đĩa (CHƯA `git commit` / `push` / OTA):**
  - Đã sửa (`4 files, +42/-16`): `js/translate.js`, `index.html` (L832), `sw.js` (`ttv-shell-v43`), `AGENTS.md` (L6).
  - Tệp mới chưa track: `tests/test_translate_migration.mjs`, `docs/specs/09-per-book-ai-models.md`.
  - Đã đồng bộ sẵn `android-app/app/src/main/assets/www` (`SYNC_WWW_OK files=61 size=4.53 MB`).
  - Kiểm chứng đã chạy pass: `node tests/test_translate_migration.mjs` (`TRANSLATE_MIGRATION_TEST_OK`), `fast_check` (`js-syntax`: `checked=1, failures=0` | `sw-audit`: `cache=[ttv-shell-v43], missing=0`).
- **Dữ liệu Rate Limit thật của tài khoản Google AI Studio (ảnh 22/12/2026):**
  - `Gemini 3.5 Flash Lite` (`gemini-3.5-flash-lite`): **`17 / 15 RPM`** *(vượt trần)* · `10.69K / 250K TPM` *(4%)* · `125 / 500 RPD` *(25%)* → **Model chính tối ưu**.
  - `Gemini 3.6 Flash` (`gemini-3.6-flash`): `4 / 5 RPM` · `315 / 250K TPM` · `12 / 20 RPD` → **Chỉ làm dự phòng (fallback)**.
  - `Gemini 4 Hydrogen` / `Gemini Helium`: `5 RPM`, `20 RPD` → không đưa vào fallback dịch hàng loạt.
  - Tổng 28 ngày: `229` requests (`182.506` input / `105.273` output tokens), `Success Rate` đã bật lại `100%`. Lỗi `404` đen do `gemini-2.0-flash-lite` ngừng; `429` xanh do vượt `15 RPM`; cột đỏ lớn nhất cần kiểm tra thêm bên dưới `Total API Errors` (thường `503`/`400`).
- **Ràng buộc kỹ thuật:** Vanilla ES module thuần, 100% token `styles/tokens.css`, Mobile-First `375px` & `1280px`, `prefers-reduced-motion`, Zero-PII **Luật 91/2025/QH15** (`ttv.apiKeys` chỉ lưu ở `localStorage` máy người dùng, không xuất kèm backup mặc định/WebDAV/Git; `translatePrefs` chỉ chứa metadata phi bí mật). Không tự fallback chéo hãng (tránh trừ tiền ngoài ý muốn). Không xóa/ghi đè cache bản dịch cũ (`bookId::chapterId::id`) hay đoạn `manual: true`.

## Bảng bước & Tiêu chí nghiệm thu
| Bước | Đầu việc | Tệp dự kiến | Tiêu chí đạt (Verify) | Trạng thái |
| :-: | :--- | :--- | :--- | :---: |
| 9.0 | **Hotfix Gemini `HTTP 404` & Fallback đúng tài khoản:** Đổi `PROVIDERS.gemini.defaultModel` → `gemini-3.5-flash-lite`, `DEFAULT_FALLBACK_MODELS.gemini` → `['gemini-3.5-flash-lite', 'gemini-3.6-flash']`, `PROVIDERS.openrouter.defaultModel` → `google/gemini-3.5-flash-lite` (`fallback`: `['google/gemini-3.5-flash-lite', 'google/gemini-2.5-flash-lite']`); thêm `RETIRED_MODEL_MIGRATIONS` & `migrateRetiredModel()` tự chuyển `gemini-2.0-*` / `gemini-2.5-flash` cũ trong `localStorage` → `gemini-3.5-flash-lite`; cập nhật placeholder `index.html:832`; bump `sw.js` → `ttv-shell-v43`; sync Android | `js/translate.js`, `index.html`, `sw.js`, `AGENTS.md`, `tests/test_translate_migration.mjs` | `TRANSLATE_MIGRATION_TEST_OK`, `js-syntax` & `sw-audit` PASS (`ttv-shell-v43`), `SYNC_WWW_OK` *(chưa commit/push)* | `[x]` |
| 9.0b | **Tối ưu Free Tier theo Rate Limit thật (đề xuất, chưa làm):** Tăng `batchDelayMs` mặc định từ `4500ms` → `6000ms` (giữ `<= 10 RPM`, dưới trần `15 RPM`) và cân nhắc nâng cỡ lô `chunkItemsForBatch` từ `15–25 đoạn (~1.200–2.000 ký tự)` → `25–35 đoạn (~2.500–3.200 ký tự)` vì `TPM` mới dùng `4%` | `js/translate.js`, `index.html` (`#pref-batch-delay`) | Unit test chunking + pacing pass; không vọt quá `15 RPM` | `[x]` |
| 9.1 | **Lõi cấu hình dịch 3 tầng & 6 Preset văn phong:** Thêm `GENRE_PRESETS` (`default`, `light-novel`, `xianxia`, `modern-zh`, `western-fantasy`, `nonfiction`), `normalizeBookTranslatePrefs`, `resolveEffectiveTranslatePrefs({ globalPrefs, seriesMeta, bookMeta })`; tiêm preset + `styleNote` (≤300 ký tự) vào `buildBatchPromptPayload` & `buildSingleSystemPrompt`; giữ nguyên khóa cache `bookId::chapterId::id`; chuẩn hóa `translatePrefs` trong `normalizeBookMeta` & `normalizeSeriesRecord` (`js/db.js`) | `js/translate.js`, `js/db.js` | Unit test Node xác nhận kế thừa `Sách → Bộ → Mặc định`, prompt đúng từng preset, cắt `styleNote` ≤300 ký tự, thiếu key không fallback chéo hãng | `[x]` |
| 9.2 | **Quản lý 4 ô API key riêng trong Cài đặt:** Hiển thị 4 hãng (`Google Gemini`, `DeepSeek`, `OpenRouter`, `OpenAI`) kèm trạng thái *Đã lưu / Chưa có*, nút *Hiện/Ẩn* & *Xóa*; kiểm tra kết nối từng hãng dùng đúng key đã lưu trong `localStorage['ttv.apiKeys']` | `index.html`, `app.js`, `styles/app.css` | Nhập/lưu/ẩn/xóa độc lập từng key; không xuất kèm backup mặc định hay WebDAV | `[x]` |
| 9.3 | **Sheet cấu hình dịch Sách/Bộ & tích hợp Trình đọc:** Tạo `#translate-profile-sheet` (tái dùng `.u336-sheet`) mở từ Chi tiết Sách/Bộ & bảng Dịch AI trong trình đọc; hiện rõ nguồn đang kế thừa, nút *"Đặt lại về kế thừa"* 1 chạm; truyền `bookMeta`/`seriesMeta` vào `translateBatch`/`translateText` & cập nhật badge `#tr-sheet-provider` | `index.html`, `js/library.js`, `js/bilingual.js`, `js/reader.js`, `styles/library.css`, `styles/bilingual.css` | Đổi `Slime = Gemini`, `Tiên hiệp = DeepSeek` chạy độc lập đúng model/prompt; giữ nguyên cache cũ; 0 hex lạc ngoài `tokens.css`; `375px` sạch | `[x]` |
| 9.4 | **Test, Kiểm định, Đồng bộ APK & Nghiệm thu Đợt 9:** Thêm `tests/test_translate_profiles.mjs`, chạy toàn bộ unit test + `fast_check`, kiểm tra Privacy Gate Luật 91/2025/QH15, bump `sw.js` (`ttv-shell-v44`), `android-app/sync-www.ps1`, cập nhật `AGENTS.md`, tick `Converge [x]`; khi người dùng lệnh thì nâng `build.gradle.kts` lên **`1.2.2 (code 6)`** để commit/push/OTA | `tests/test_translate_profiles.mjs`, `sw.js`, `AGENTS.md`, `android-app/app/build.gradle.kts`, `docs/specs/09-per-book-ai-models.md` | Test & `fast_check` pass 100%, `SYNC_WWW_OK`, 0 rò PII/key | `[x]` |

## Ghi chú mở chat mới
- Ở chat mới, đọc tệp này đầu tiên (`docs/specs/09-per-book-ai-models.md`).
- Chọn 1 trong 2 hướng ngay từ đầu:
  1. **Đẩy hotfix trước:** Hoàn tất `Bước 9.0b` (nếu muốn) → commit/push & phát hành OTA **`v1.2.2 (code 6)`**.
  2. **Làm tiếp Đợt 9:** Triển khai `Bước 9.0b` + `9.1 → 9.4` rồi phát hành **`v1.2.2 (code 6)`** một lần.

## Đối chiếu lệch (Converge khi hoàn tất)
- [x] Mọi mục tiêu & ràng buộc đã khớp code thực tế.
- [x] Các điểm lệch phát sinh (cập nhật: đã hoàn tất trước `Bước 9.0` hotfix Gemini 404 + đổi fallback `gemini-3.8-flash` → `gemini-3.6-flash` theo ảnh Rate Limit thật; tách UI `#translate-profile-sheet` thành module gọn `js/translate-profile.js` và precache trong `sw.js = ttv-shell-v44`; chờ lệnh người dùng mới nâng `build.gradle.kts` `1.2.2 (code 6)` & commit/push/OTA) đã cập nhật lại vào bảng trên.
