# Đối chiếu với Claude in Chrome — còn thiếu gì

Nguồn: `docs/claude-bundle-analysis.md` (bundle 1.0.112, đọc 2026-12-12) đối chiếu với code
hiện tại của repo này. Mỗi dòng dưới đây được kiểm bằng lệnh, không bằng trí nhớ:

```sh
grep -oE "name: '[a-z_]+'" shared/mcp-tools.mjs | sort -u     # 13 tool hiện có
grep -rhoE "'(Page|Input|Emulation|Network|Runtime)\.[a-zA-Z]+'" extension/src/ | sort -u
node -e "console.log(JSON.parse(require('fs').readFileSync('extension/manifest.json')).permissions)"
```

Trạng thái hiện tại: **13 tool**, **5 CDP method**, **10 permission**, content script chỉ top frame.

---

## 1. Đã có, không cần làm lại

| Chức năng của Claude in Chrome | Trạng thái ở repo này |
| --- | --- |
| `chrome.debugger` + `Input.dispatchMouseEvent` / `dispatchKeyEvent` / `insertText` | ✅ có, cùng cách |
| `Page.captureScreenshot` | ✅ có, kèm `clip` + báo `cssWidth`/`pixelWidth`/`dpr` riêng |
| `tabGroups.update` theo **domain**, idle 30 phút | ✅ có (`groups.js`, `18e5` ms) |
| `sidePanel` | ✅ có, panel + Pause + log |
| DOM walker tự viết, không dùng `Accessibility.getFullAXTree` | ✅ có (`walker.js`) |
| Ref qua `WeakRef` + `.deref()` | ✅ có, thêm `documentId` để fail closed |
| Shadow DOM, `HTMLSlotElement.assignedNodes({flatten:true})` | ✅ có |
| Phát hiện field nhạy cảm theo `type`, `autocomplete`, `-webkit-text-security`, `font-family` | ✅ có, **thêm** name/id/placeholder/aria-label |
| Cursor animation: `glideMaxMs`, `jumpAfterIdleS`, `skipCursorWait` | ✅ có (`GLIDE_CAP_MS` 220, idle 2 s, immediate/glide) |
| Click phải / giữa / double / triple | ✅ có (`button`, `clickCount`) |

Ba bug đã sửa ở repo này mà bundle không cho thấy họ xử lý: **B1** lệch 2 px, **B3** depth 15,
**B2** hai chuột. Về B2, `docs/verification.md` §5.4 nói họ có "shared-computer control lease"
nhưng **bundle analysis không xác nhận được** — coi đó là điểm chưa kiểm chứng, đừng trích dẫn
như sự thật.

---

## 2. Thiếu — xếp theo mức hỏng thật

### P0 — thiếu là sản phẩm hỏng, không phải thiếu tính năng

| # | Chức năng | Claude in Chrome | Repo này | Vì sao P0 |
| --- | --- | --- | --- | --- |
| 1 | `Page.handleJavaScriptDialog` | có (3 lần trong bundle) | ✅ **xong** (phase 09) | Đo lại: dialog **không** làm treo trang, nhưng Chrome tự dismiss sau ~13 ms và trang nhận `false`. Giải pháp là `page_dialog action=arm` trước, rồi handler trả lời đồng bộ để thắng cuộc đua. Gate: `test:dialog`. |
| 2 | Báo cho agent biết snapshot bị cắt | `truncated at 10000 elements` | ✅ **xong** (phase 09) | `truncated`, `truncatedReason`, `shown`, `reached`; MCP trả `truncationNotice` **ngoài** envelope. Gate: `test:truncation`. |
| 3 | `page_frames` trả `granted` thật | — | ✅ **xong** (phase 09) | `granted` là boolean thật + `sameOriginAsTop`. Gate: `test:iframe`. |

### P1 — thiếu thì agent làm việc kém rõ rệt

| # | Chức năng | Claude in Chrome | Repo này | Vì sao |
| --- | --- | --- | --- | --- |
| 4 | `find` (tìm element theo text/role) | có | **0** | Trang 2400 node: snapshot trả 444 dòng, agent phải đọc hết để tìm một nút. `find` trả đúng vài ref. Đây là chức năng tiết kiệm token nhiều nhất. |
| 5 | `get_page_text` | có | ✅ **xong** (phase 10) — `page_get_text`, không lấy value field. Gate: `test:read-tools` | Đọc bài viết cần text thuần; outline chỉ có tên element, không có nội dung. |
| 6 | `read_console_messages` | có | ✅ **xong** (phase 10) — `page_console` + exception chưa bắt. Gate: `test:read-tools` | Agent sửa lỗi JS trong trang thì phải thấy `console.error`/exception. Không có thì nó đoán. |
| 7 | Content script `all_frames: true` | có | ✅ **xong** (phase 11) — overlay + lease trong mọi frame; khung/badge chỉ ở top. Gate: `test:iframe` | Overlay và lease detector không tồn tại trong iframe. Agent bấm trong iframe: không có cursor, không phát hiện người can thiệp. |
| 8 | `batch` / `browser_batch` | có | ✅ **xong** (phase 12) — `page_batch`, chỉ action tool, kiểm lease từng bước. Gate: `test:batch` | 10 click = 10 round-trip MCP + 10 lần kiểm lease. Gộp lại rẻ hơn nhiều và ít cửa sổ race hơn. |
| 9 | `redactMaskedFields` | có | **đã sửa trong lần đối chiếu này** | Xem §4 — việc kiểm lại phát hiện một lỗi thật, đã sửa và có test. |
| 10 | `Emulation.setFocusEmulationEnabled` | có | ✅ **xong** (phase 11) — đo được `document.hasFocus()===true` trên tab nền, input tới trang. Gate: `test:focus` | Tab nền không có focus → `document.hasFocus()` false → nhiều site chặn input hoặc bỏ qua phím. Agent chạy trên tab nền sẽ "không làm gì cả" mà không báo lỗi. |

### P2 — thiếu thì UX kém, không hỏng

| # | Chức năng | Claude in Chrome | Repo này |
| --- | --- | --- | --- |
| 11 | `commands`: `toggle-side-panel` (Cmd+E), `stop` | có | ✅ **xong** (phase 13) — ⌘E / ⇧⌘E. Gate: `test:ux` |
| 12 | `contextMenus` | có | ✅ **xong** (phase 13) — chỉ ghi log + mở panel, **không** gọi tool. Gate: `test:ux` |
| 13 | `notifications` | có | ✅ **xong** (phase 13) — chỉ khi panel đóng, rate limit 30 s. Gate: `test:ux` |
| 14 | `left_mouse_down` / `left_mouse_up` riêng | có | ✅ **xong** (phase 12) — `page_mouse_down/up`, có nhả tự động + log `orphan-press`. Gate: `test:pointer` |
| 15 | `mouse_move` riêng | có | ✅ **xong** (phase 12) — `page_mouse_move` nhiều bước, hover menu mở được. Gate: `test:pointer` |
| 16 | `hold_key` | có | ✅ **xong** (phase 12) — luôn nhả, trần 5 s. Gate: `test:pointer` |
| 17 | `cursor_position` | có | ✅ **xong** (phase 12) — `page_cursor_position`, chỉ đọc. Gate: `test:pointer` |
| 18 | `resize_window` | có | ✅ **xong** (phase 13) — không đổi vị trí cửa sổ. Gate: `test:ux` |
| 19 | `zoom` (page zoom) | có | ✅ **xong** (phase 13) — clamp 0.25–5, G-Align vẫn đúng ở mức vừa đặt. Gate: `test:ux` |
| 20 | `Page.bringToFront` | có | **0** — chỉ dùng khi thật cần, xem §3 |
| 21 | `Page.startScreencast` | có | **0** — screencast liên tục, hiện chỉ chụp từng lần |
| 22 | `Input.cancelDragging` | có | **0** — repo phát `mouseReleased` thủ công; đủ trong test, chưa chắc đủ khi browser ở trạng thái drag native |
| 23 | Panel zoom keys | có | **0** |
| 24 | `Network.setBypassServiceWorker` | có | **0** |
| 25 | `update_plan` | có | ✅ **xong** (phase 13) — hiển thị trong panel, không đổi quyền hạn. Gate: `test:ux` |

### P3 — có trong bundle nhưng **không nên** copy

| Chức năng | Lý do không copy |
| --- | --- |
| `externally_connectable: claude.ai`, transport qua cloud | Kiến trúc ngược lại có chủ đích: agent chạy local, loopback. Đã chốt ở plan §3. |
| `identity` permission | Repo này không có tài khoản, không cần. |
| `gif_creator` | Trang trí; tốn quota và thêm bề mặt tấn công. |
| Content script trên `meet.google.com` | Tích hợp riêng của sản phẩm họ. |
| `upload_image` | Gửi file từ máy user lên trang — rủi ro cao, cần thiết kế riêng chứ không copy. |
| `offscreen` document | Chỉ cần cho screencast/gif. |
| `idle`, `favicon`, `unlimitedStorage`, `downloads` | Không có nhu cầu tương ứng. |
| Cursor motion để **né phát hiện bot** | README §7.3 đã chốt: animate là để user thấy, không phải để giả làm người. |

---

## 3. Đã làm ngay trong lúc đối chiếu

| Việc | Trạng thái |
| --- | --- |
| Tooltip hành động trên con trỏ (`Click "Press me"`, `Type 12 chars`, `Scroll down 500px`, `Press Enter`, `Drag`, `Batch 3/10`) | ✅ xong — `tests/e2e/tooltip.spec.mjs`, 5 gate |
| Bỏ vòng tròn quanh con trỏ (yêu cầu của user) | ✅ xong — chấm 3 px + đầu mũi tên là mốc đo, `hasRing: false` được assert |
| Scroll tới element trước khi click (`scrollIntoView` + `inViewport`) | ✅ xong — click ngoài viewport không còn rơi vào khoảng không |
| Walker đọc được text trong `<section>`/`<article>`/`<li>`/`<td>` | ✅ xong — trước đó trang dựng bằng `<section>` trả 0 entry dù 60 node hiển thị |
| Lease theo từng action, không giữ HELD giữa các lần gọi | ✅ xong — 100 click liên tiếp không còn `LEASE_LOST` |
| Chạy gate ở chế độ headless (không bật cửa sổ Chrome) | ✅ xong — chỉ G-Lease chạy headful vì cần chuột OS thật |

## 4. Kế hoạch bổ sung phần còn thiếu

Toàn bộ nhóm P0–P2 dưới đây đã thành plan thi hành:
[`plans/20261212-2300-parity-gaps/plan.md`](../plans/20261212-2300-parity-gaps/plan.md)
— 5 phase, mỗi phase có gate chạy được.

| Phase | Nội dung | Nhóm |
| --- | --- | --- |
| 09 | dialog CDP, báo truncation, `page_frames` grant thật | P0 |
| 10 | `find`, `get_page_text`, `read_console_messages` | P1 |
| 11 | `all_frames` cho overlay + lease, focus emulation | P1 |
| 12 | `batch`, `mouse_down/up`, hover, `hold_key`, `cursor_position` | P1–P2 |
| 13 | phím tắt, context menu, notifications, `update_plan`, `resize_window`, `zoom` | P2 |

## 5. Việc nên làm trước — 5 mục, theo thứ tự

| Thứ tự | Việc | Vì sao trước | Gate đề xuất |
| --- | --- | --- | --- |
| 1 | `Page.handleJavaScriptDialog` | Một `alert()` làm treo mọi thứ. Đây là lỗi duy nhất trong danh sách khiến sản phẩm **không dùng được** trên một trang bình thường. | `test:dialog` — trang gọi `confirm()`, agent click, phải nhận `DIALOG_OPEN` + `page_dialog` xử lý được (phase 09) |
| 2 | Báo truncation trong kết quả snapshot | Rẻ, và sửa một kiểu sai nguy hiểm: agent tưởng đã thấy hết trang | `test:truncation` — trang 20 000 node, kết quả phải có `truncated: true` + `shown`/`total` |
| 3 | `all_frames: true` cho overlay + sửa `page_frames` trả grant thật | Hai lỗi cùng một vùng: iframe là nơi agent mù nhất | `test:iframe` — bấm trong iframe có cursor, phát hiện người; `page_frames` trả `granted: true/false` thật |
| 4 | `find` | Tiết kiệm token nhiều nhất cho mọi tác vụ trên trang lớn | `test:find` — 2400 node, `find("Press me")` trả đúng 1 ref, không cần snapshot |
| 5 | `get_page_text` + `read_console_messages` | Hai thứ agent hỏi nhiều nhất sau khi đã snapshot | `test:read` — text khớp nội dung trang; console trả đúng `console.error` đã phát |

Sau 5 mục này mới tới nhóm P2 (commands, notifications, mouse_down/up, hover).

## 6. Lỗi thật tìm được khi đối chiếu — giá trị field bị rò vào snapshot

Việc kiểm lại `redactMaskedFields` không phải chuyện lý thuyết. `accessibleName()` trong
`extension/src/walker.js` có nhánh:

```js
const value = el.value;
if (typeof value === 'string' && value) return truncate(value);
```

Tức là **giá trị thật của field trở thành "tên" của element** trong outline. Hệ quả cụ thể:

- user đã autofill mật khẩu → `deps/password` nằm trong `outline[].name`;
- OTP đã điền sẵn → 6 chữ số nằm trong outline;
- số thẻ đã lưu → nằm trong outline.

Rồi outline được bọc trong envelope "untrusted page content" và **gửi cho agent như một nhãn
trang**. Đúng thứ mà `docs/security-model.md` cam kết không bao giờ xảy ra, chỉ khác đường vào:
không phải qua `page_type` (chỗ đã bị chặn) mà qua `page_snapshot`.

Đã sửa:

- `el.value` chỉ còn dùng cho `input[type=submit|button|reset]`, nơi value **là** nhãn.
- `form.valueLength` → `form.hasValue` (boolean). Độ dài là kênh phụ: OTP 6 số = value 6 ký tự.
- Test mới trong `tests/e2e/sensitive.spec.mjs`: trang có 3 field đã điền sẵn, khẳng định chuỗi
  giá trị **không** xuất hiện ở bất kỳ đâu trong kết quả snapshot, và `valueLength` không tồn tại.
- Test đã được chứng minh bắt được bug: đưa nhánh `el.value` trở lại thì test fail, bỏ đi thì pass.

Đây là lý do việc đối chiếu với sản phẩm khác có ích: không phải để copy tính năng, mà vì câu hỏi
"họ làm gì ở chỗ này" buộc phải mở code của mình ra xem lại.

## 7. Không kết luận được từ bundle

- Prompt hệ thống và state machine của họ — không đọc được.
- Cách họ chọn element khi `read_page` thiếu (chỉ thấy tồn tại `find` + click theo toạ độ).
- Có control lease hay không.
- Cách họ xử lý MV3 service worker bị suspend khi đang chạy screencast.

Những điểm này không nên trích dẫn như "họ làm thế" khi viết tài liệu cho repo này.
