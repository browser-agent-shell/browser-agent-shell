---
plan: parity-gaps
slug: 20261212-2300-parity-gaps
status: implemented
created: 2026-12-12
project: chrome-agent-shell
root: ~/Self-Works/chrome-agent-shell
mode: auto
phases: 7
authority: plan.md là mục lục; phase files là thẩm quyền thi hành
source: docs/parity-with-claude-in-chrome.md
---

# Plan: bổ sung phần còn thiếu so với Claude in Chrome

Nguồn: `docs/parity-with-claude-in-chrome.md` — bản đối chiếu bundle 1.0.112 với code hiện tại,
mỗi dòng kiểm bằng lệnh. Plan này chỉ chứa **những gì còn thiếu thật**, không lặp lại phần đã có.

Trạng thái xuất phát (đo được, không phải ước lượng):

| | |
| --- | --- |
| Tool hiện có | 13 (`shared/mcp-tools.mjs`) |
| CDP method đang dùng | 5 (`Input.dispatchMouseEvent`, `dispatchKeyEvent`, `insertText`, `Page.captureScreenshot`, `Runtime.evaluate`) |
| Content script | chỉ top frame (`all_frames: false`) |
| Gate | 50 test e2e, xanh trên Chrome for Testing 151 |
| Chạy test | headless mặc định; chỉ G-Lease chạy headful vì cần chuột OS thật |

## 1. Nguyên tắc của plan này

1. **Chỉ thêm thứ có gate.** Mỗi tool mới đi kèm một `tests/e2e/*.spec.mjs` chạy được bằng
   `npm run`. Không có gate thì không tính là xong — đây là lý do plan trước bắt được 8 bug.
2. **Không copy kiến trúc của họ.** README §4 đã chốt transport local; plan này không đụng vào.
3. **Không thêm quyền Chrome nếu không cần.** Mỗi permission là một dòng reviewer hỏi.
4. **Không mở rộng scope quá P1 trong một lượt.** Nhóm P2 gom vào một phase riêng, cắt được.

## 2. Phase map

| Phase | Nội dung | Ưu tiên | Phụ thuộc | Cắt được? |
| --- | --- | --- | --- | --- |
| [09](phase-09-critical-gaps.md) | Dialog CDP, báo truncation, `page_frames` grant thật | **P0** | — | Không |
| [10](phase-10-reading-tools.md) | `find`, `get_page_text`, `read_console_messages` | P1 | 09 | Không |
| [11](phase-11-frames-focus.md) | `all_frames` cho overlay + lease, focus emulation | P1 | 09 | Không |
| [12](phase-12-pointer-batch.md) | `batch`, `mouse_down/up`, `mouse_move`, `hold_key`, `cursor_position` | P1–P2 | 10 | Một phần |
| [13](phase-13-browser-ux.md) | `commands`, context menu, notifications, `update_plan`, `resize_window`, `zoom` | P2 | 12 | Có |
| [14](phase-14-tabs-focus.md) | `tabs_focus`: đưa tab ra trước khi người dùng yêu cầu xem | P1 | 13 | Không |
| [15](phase-15-page-upload.md) | `page_upload`: đưa file trên máy vào `input[type=file]` | P1 | 14 | Không |

Đường găng: `09 → 10 → 11 → 12 → 13`.

Phase 09 là phase duy nhất mà thiếu nó thì sản phẩm **hỏng trên trang bình thường**: một
`confirm()` là mọi dispatch sau đó treo.

## 3. Việc đã sửa trong lúc làm đối chiếu (không cần plan)

Ghi lại để không ai làm lại, và vì mỗi cái đều có test:

| Lỗi | Sửa ở đâu | Test |
| --- | --- | --- |
| `accessibleName` trả `el.value` → mật khẩu autofill lọt vào outline | `walker.js` | `sensitive.spec.mjs` "never leaks its value" (đã chứng minh fail khi đưa bug lại) |
| Pause không tới daemon, dù tài liệu nói có | `bridge.mjs` `POST /control/pause`, `bridge-client.mjs` | `mcp.spec.mjs` "the panel Pause reaches the daemon" |
| Bấm vào element ngoài viewport rơi vào khoảng không mà vẫn báo thành công | `walker.js` scroll-into-view + `inViewport` | `sensitive.spec.mjs` (15 field, viewport 413px) |
| Lease giữ HELD giữa các action → chuột vô can làm lần gọi sau fail | `sw.js` `leasedTool` release trong `finally` | `trusted.spec.mjs` 100 click liên tiếp |
| Artifact `buttons:0` lúc bấm của Chrome bị đọc là người | `overlay.js` `pressConfirmed` (thứ tự trước/sau khi nhấn, không dùng timer) | `trusted.spec.mjs`, `click-through.spec.mjs` |
| Test chạy hiện cửa sổ Chrome | `_harness.mjs` headless mặc định | cả suite |
| Tooltip hành động trên con trỏ (user yêu cầu) | `overlay.js`/`overlay.css` `.tip` | `tooltip.spec.mjs`, 5 gate |
| Bỏ vòng tròn quanh con trỏ (user yêu cầu) | `overlay.js`/`overlay.css` | `overlay-align.spec.mjs` assert `hasRing === false` |
| Walker bỏ sót text trong `<section>`/`<article>`/`<li>`/`<td>` | `walker.js` `roleOf` + `emitsText` | `snapshot-spa.spec.mjs` |

## 4. Những gì **không** làm, và vì sao

Liệt kê để plan không bị hiểu là "còn thiếu hết":

- `identity`, `externally_connectable` → không có tài khoản, không có cloud.
- `gif_creator`, `offscreen`, `downloads`, `unlimitedStorage`, `idle`, `favicon` → không có nhu cầu
  tương ứng; thêm quyền chỉ làm review khó hơn.
- Content script trên `meet.google.com` → tích hợp riêng của sản phẩm họ.
- `upload_image` → gửi file từ máy user lên trang; cần thiết kế bảo mật riêng, không nằm trong
  plan này. Nếu làm sau thì phải có confirm từng lần.
- Animate con trỏ để **né phát hiện bot** → README §7.3 đã chốt ngược lại.

## 5. Định nghĩa "xong" cho toàn plan

1. Mọi tool mới có mặt trong `shared/mcp-tools.mjs` và `tools/list` trả đúng số lượng.
2. Mỗi tool mới có gate chạy bằng `npm run test:<tên>`.
3. `npm run test:gates` xanh trên Chrome for Testing; `npm run test:stable` xanh trên Chrome stable.
4. `docs/parity-with-claude-in-chrome.md` được cập nhật: dòng nào xong thì đổi trạng thái, kèm tên
   gate.
5. Không thêm permission nào ngoài những cái đã có, trừ khi phase nói rõ và có lý do.

---

## 6. Trạng thái thi hành (2026-12-12)

| Phase | Trạng thái | Gate |
| --- | --- | --- |
| 09 critical gaps | ✅ xong | `test:dialog` (7), `test:truncation` (3) |
| 10 reading tools | ✅ xong | `test:find` (5), `test:read-tools` (5) |
| 11 frames + focus | ✅ xong | `test:iframe` (5), `test:focus` (1) |
| 12 pointer + batch | ✅ xong | `test:pointer` (5), `test:batch` (6) |
| 13 browser UX | ✅ xong | `test:ux` (5) |

Tool surface: **26** (phase 05 có 13, cộng 13 tool của plan này). Con số "13 → 21 → 24"
trong các phase file là ước lượng viết trước khi làm; số thật ghi ở
`tests/unit/tools-schema.test.mjs` và test đó là nguồn đúng.

### Những chỗ plan nói khác thực tế

1. **Dialog không làm treo trang** (phase 09 giả định có). Đo được: Chrome tự dismiss sau
   ~13 ms và trang nhận `false`. Thiết kế đổi thành *arm rồi hành động*: người dùng xác nhận
   ý định trước, handler trả lời đồng bộ để thắng cuộc đua. Ghi lại trong `extension/src/dialog.js`.
2. **`elementFromPoint` không dùng được để kiểm "hiển thị"**: element dưới màn hình vẫn hiển
   thị nhưng không có điểm nào trong viewport trúng nó. Đã bỏ khỏi `find`.
3. **Element trong iframe khác realm** nên `instanceof Element` sai — walker bỏ sót sạch nội
   dung iframe cho tới khi đổi sang `nodeType === 1`.
4. **`chrome.tabs.sendMessage` không chỉ định frame** trả lời từ frame bất kỳ; overlay trong
   iframe trả toạ độ sai. Giờ luôn `frameId: 0`.
5. **Cửa sổ test mặc định chỉ ~756×413**, không phải viewport yêu cầu; harness giờ truyền
   `--window-size`. Nhiều "lỗi sản phẩm" trước đó là hệ quả của việc này.
6. **Batch không phát hiện bước submit** khi đọc `args.name` (bước chỉ có `ref`). Giờ resolve
   ref để lấy tên trước khi chạy.

### Còn lại

- `Page.bringToFront`, `startScreencast`, `Input.cancelDragging`, `Network.setBypassServiceWorker`,
  panel zoom keys: **không làm**, có lý do ghi trong `docs/parity-with-claude-in-chrome.md` §2 P3
  và §P2 (bringToFront).
- Notification cần icon: đã thêm `extension/media/icon128.png` sinh bằng script, nhưng chưa có
  test nào kiểm ảnh hiển thị thật (chỉ kiểm đường gọi).
