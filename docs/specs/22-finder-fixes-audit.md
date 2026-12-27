# Spec: Tiểu Thư Viện — Đợt 22 (Tìm Truyện Việt → Gốc, Vá Lỗi Audit & Tối Ưu Android)

- **Mục tiêu:** Nâng cấp tab **Tìm truyện** tự động quy đổi tên tiếng Việt → tên gốc Trung/Nhật/Anh theo 3 tầng (Cục bộ không dấu → Wikipedia/Wikidata miễn phí → AI BYOK), sửa lỗi UI (`#nf-blocked-box[hidden]`, mũi tên `.nf-select`), vá các lỗi *Must fix* / *Should fix* từ kiểm toán `/init audit` (#1–#7, #9–#11), và đồng bộ phát hành Android `v1.5.0` (`versionCode = 16`).
- **Ràng buộc kỹ thuật:** Vanilla ES modules không bundler, vỏ `Warm Folio` từ `styles/tokens.css`, HTTPS-only zero-log chống SSRF tuân thủ Zero-PII Luật 91/2025/QH15, tối ưu RAM 8 GB.
- **Quyết định:** Mục #8 (thu gọn ~800 dòng export thừa ở `js/mangadex.js` / `js/sources.js`) tạm giữ nguyên để không ảnh hưởng test cũ.

## Bảng bước thực hiện
| Bước | Đầu việc | Tệp chính | Tiêu chí đạt (Verify) | Trạng thái |
| :-: | :--- | :--- | :--- | :---: |
| **22.1** | **Tìm truyện Việt → tự ra bản Trung/Nhật/Anh + Sửa UI + Vá #1 (Zip bomb):** Quy đổi 3 tầng (local không dấu / Wikipedia-Wikidata miễn phí / AI BYOK), xếp hạng ưu tiên kết quả đúng chữ gốc, ẩn chuẩn `#nf-blocked-box[hidden]`, căn `.nf-select`, chặn zip bomb theo byte giải nén thực tế (`AbortController` + `onprogress`). | `js/novel-finder.js`, `js/novel-finder-ui.js`, `styles/app.css`, `index.html`, `tests/test_novel_finder.mjs` | Test Node pass; test trực tiếp trên `127.0.0.1:8787` với tên Việt ra tên Trung không cần API key, hết khung đỏ trống. | `[x]` |
| **22.2** | **Vá lỗi lõi Dịch hàng loạt, TTS & Backup (#3, #4, #5, #10):** Hết kẹt `'running'` khi chương cuối lỗi đơn lẻ; thanh tiến độ TTS mượt cho `standbyAudio`; khớp cache dịch hàng loạt theo `id` + `srcHash`; đồng bộ `ttv.ttsCustomCfg` có validate URL. | `js/batch-translate.js`, `js/tts.js`, `js/backup.js`, các test tương ứng | Unit test mới & cũ pass 100%; kiểm tra TTS trên localhost. | `[x]` |
| **22.3** | **Tối ưu Android Native (#2, #6) & Dọn lặp cầu nối (#9):** Tải tệp 15 MB qua file tạm nội bộ `WebViewAssetLoader` (bỏ đẩy ~20 MB Base64 qua `evaluateJavascript`); `NativeWebDavClient.kt` ưu tiên IPv4 & thử tối đa 3 IP; gom boilerplate `waitForNativeEvent`. | `MainActivity.kt`, `NativeWebDavClient.kt`, `js/android-bridge.js`, unit test Kotlin | Unit test Kotlin + Node pass, không lỗi đồng bộ. | `[x]` |
| **22.4** | **Dọn CSS chết (#7), Đồng bộ `www` & Nâng mốc Android (#11):** Xóa ~290 dòng CSS chết tab Khám phá cũ; bump `sw.js` (`ttv-shell-v66`); nâng `versionCode = 16`, `versionName = "1.5.0"`; đồng bộ `sync-www.ps1`, full test + Cổng Commit. | `styles/app.css`, `sw.js`, `build.gradle.kts`, `AGENTS.md` | Full test xanh, `WWW_SYNC_DIFFS = 0`, `Ponytail Review` sạch *Must fix*. | `[x]` |

## Đối chiếu lệch (Converge khi hoàn tất)
- [x] Mọi mục tiêu & ràng buộc đã khớp code thực tế.
- [x] Các điểm lệch phát sinh (nếu có) đã cập nhật lại vào bảng trên (bổ sung tinh chỉnh `::picker-icon`/chevron `.nf-select`, lọc độ khớp Wikipedia/Wikidata `isRelevantWikiTitleMatch` & khử trùng `qid`, giữ lại export thừa ở `mangadex.js`/`sources.js` theo thỏa thuận).
