---
plan: parity-gaps
slug: 20261212-2300-parity-gaps
status: implemented (09-21)
created: 2026-12-12
project: chrome-agent-shell
root: ~/Self-Works/chrome-agent-shell
mode: auto
phases: 13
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
| [16](phase-16-form-controls.md) | `select`, date/time/color/range, contenteditable không ARIA | **P0** | 15 | Không |
| [17](phase-17-files.md) | Chặn hộp chọn file; `page_drop_files` cho dropzone | **P0** | 15, 16 | Không |
| [18](phase-18-downloads.md) | `page_download`: bấm, chờ, báo đúng file trên đĩa | P1 | 16 | Không |
| [19](phase-19-wait.md) | `page_wait_for`: điều kiện thật thay cho `sleep` | P1 | 16 | Không |
| [20](phase-20-native-ui.md) | HTTP auth + permission prompt (UI của Chrome) | P2 | 19 | Một phần |
| [21](phase-21-capture.md) | Screenshot cả trang, `page_pdf`, `page_clipboard` | P2 | 17 | Có |

Đường găng: `09 → 10 → 11 → 12 → 13 → 14 → 15 → 16 → 17`.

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
- `upload_image` → **đã làm ở phase 15** (`page_upload`), sau khi đụng đúng ca dùng thật. Thiết kế
  bảo mật: chỉ đường dẫn tuyệt đối, danh sách chặn credential store/private key/.env, và đọc lại
  bằng chứng từ trang. Không có confirm từng lần vì không còn cần: đường dẫn là do agent nêu tên,
  và cái chặn là danh sách, không phải một câu hỏi người dùng có thể bấm nhầm.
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

---

## 7. Đợt 2026-12-13 (phase 16–21)

Sáu gap còn lại được tìm bằng cách **đo**, không bằng cách đọc tài liệu đối chiếu: chạy probe
trên trang thật và đọc code. Mỗi cái có lệnh/fixture tái hiện trong phase file tương ứng.

| Đo được | Hệ quả | Phase |
| --- | --- | --- |
| `<select>`: option `ref: null`, click `BAD_ARGS`, `ArrowDown`+`Enter` không đổi value | không chọn được option nào, trên mọi form | 16 |
| `input[type=date]`: `page_type` trả `ok`, value rỗng | điền form mà agent tưởng đã điền | 16 |
| `div contenteditable` không role: không có trong outline | editor cũ bị mù hoàn toàn | 16 |
| Trang chỉ có dropzone: `page_upload` → `No element matches`; không có `drop` nào | không upload được ở uploader hiện đại | 17 |
| `grep setDownloadBehavior` → rỗng | bấm Download xong không biết file ở đâu, đúng hay lỗi | 18 |
| Không có tool chờ; cả phiên phải `sleep` cứng | chậm khi nhanh, vẫn sai khi chậm | 19 |
| `page_dialog` chỉ phủ dialog JS | basic auth và permission prompt làm trang đứng | 20 |
| `capture.js` không có `captureBeyondViewport`; không có PDF, clipboard | không đánh giá được layout dài, không "in" được | 21 |

### Trước khi bắt đầu phase 16

`page_upload` (phase 15) đang **chưa commit** tại thời điểm viết plan này: `sw.js` (bản `objectId`
+ đọc bằng `change` event), `mcp-tools.mjs`, `README.md`, `phase-15-*.md`, `tests/e2e/upload.spec.mjs`,
`tests/e2e/mcp.spec.mjs`. Unit 79/79 và G-Upload xanh. Việc đầu tiên của đợt này là commit nó, để
phase 16 bắt đầu từ một cây sạch.

### Số tool sau mỗi phase

28 (hiện tại) → 29 (16) → 30 (17) → 31 (18) → 32 (19) → 34 (20) → 36 (21).
`tests/unit/tools-schema.test.mjs` phải được cập nhật **trong cùng commit** với mỗi phase, và
`tests/e2e/mcp.spec.mjs` (danh sách tool) cũng vậy — đây là hai chỗ sẽ đỏ nếu quên.

### Định nghĩa "xong" cho đợt này

1. Mỗi phase có gate chạy được, và **chứng minh gate đỏ trước khi sửa** (chạy trên commit trước,
   dán output vào phase file). Một gate chưa từng đỏ là một gate chưa chứng minh gì.
2. Mỗi spike trong phase 17, 18, 20 có kết quả đo được ghi lại trong phase file, kể cả khi kết quả
   là "không khả dụng" — và khi đó tool trả `UNSUPPORTED` thay vì giả vờ thành công.
3. Không thêm permission Chrome nào. Mọi thứ đi qua `debugger` đã có.

### Thứ tự và cắt scope

Sáu phase này **không chạy song song được**: cả sáu đều sửa `shared/mcp-tools.mjs` và
`extension/src/sw.js`, và cả hai file đều là registry/dispatch dùng chung. Chạy song song sẽ
tạo conflict ở đúng chỗ khó merge nhất (một danh sách tool và một bảng dispatch). Vì vậy
`depends_on` ở đây là thứ tự thi hành thật, không chỉ là gợi ý.

Cắt được, theo thứ tự nên cắt nếu thiếu thời gian:

| Cắt | Mất gì | Vì sao chấp nhận được |
| --- | --- | --- |
| 21 trước | ảnh cả trang, PDF, clipboard | đều là tiện ích; `page_screenshot` hiện tại vẫn dùng được |
| 20 trước | basic auth, permission | chỉ chặn một nhóm site; người dùng vẫn tự đăng nhập được |
| 19 trước | `page_wait_for` | phiền nhưng không sai: vẫn `sleep` được |
| 18 trước | download | agent vẫn bấm được nút, chỉ không xác minh được file |

**16 và 17 không cắt.** Select và date là form cơ bản; dropzone là uploader phổ biến. Thiếu chúng
thì "điền form hộ tôi" sai một cách âm thầm — kiểu tệ nhất.

---

## 8. Trạng thái thi hành đợt 16–21 (2026-12-13)

| Phase | Trạng thái | Gate | Số đo |
| --- | --- | --- | --- |
| 16 form controls | ✅ xong | `test:select`, `test:date-field`, `test:rich-text` | selector 3 option; date set + refused ngoài min/max |
| 17 files | ✅ xong | `test:upload`, `test:upload-chooser`, `test:drop-files` | chooser bắt `backendNodeId`; drag với `dataTransfer.types = [Files]` |
| 18 downloads | ✅ xong | `test:download` | file xong 4009 byte; cắt → `canceled` 0/4009 |
| 19 wait | ✅ xong | `test:wait` | 669 / 1 / 604 / 707 ms |
| 20 native UI | ✅ xong (permission = UNSUPPORTED có lý do) | `test:auth`, `test:permissions` | realm "staging"; `Browser.*` → -32601 |
| 21 capture | ✅ xong | `test:full-page`, `test:pdf`, `test:clipboard` | 717→3126 px; PDF 32895 B |

Tool surface: **36**. Unit **85**. Mười bốn gate của đợt này chạy cùng lúc: 14/14 pass.

### Sáu bug thật do gate bắt (không phải do đọc code)

1. `page_upload`: `nodeId` bị thay sau khi gắn → dùng `objectId`; đọc lại `files` là dương tính giả
   với trang tự xoá input → chuyển sang bằng chứng `change` event.
2. `page_download`: `reject` ngoài scope trong `setTimeout` → promise không bao giờ settle → treo.
3. `page_auth`: `Fetch.enable` không được await trước khi navigate → 401 không ai trả lời.
4. `page_auth`: chờ `Fetch.authRequiredResponse` (Chrome không luôn phát) → kết luận từ `Page.*`.
5. `page_clipboard`: import vượt gốc extension → service worker chết; tham số `action` che hàm.
6. `page_wait_for`: `documentId` đọc từ page store (chỉ có sau snapshot) → dùng `webNavigation`.

### Điều plan dự đoán sai, đã sửa theo đo được

- Phase 18 giả định daemon chọn được `downloadPath`. **Không.** Tab session không có domain
  `Browser`; tool báo đúng những gì Chrome nói và không bịa đường dẫn.
- Phase 17 lo `DragData.files` có thể không dùng được → có, và là drag thật; nhánh dự phòng
  `DataTransfer` tổng hợp **không cần**, nên không có trong cây.
- Phase 20 giả định có thể grant permission → không; trả `UNSUPPORTED` thay vì giả vờ.

---

## 9. Smoke trên trang thật, và ba cải thiện (2026-12-13)

Sáu phase trước chạy gate trên trang do chính người viết tool viết ra. Điều đó chứng minh tool
làm đúng thiết kế; nó không chứng minh thiết kế gặp được trang do người khác viết. Nên có thêm
hai file **không phải gate**:

- `tests/e2e/smoke-real-sites.spec.mjs` — Wikipedia, MDN, một demo `<select>` của W3Schools.
- `tests/e2e/probe-real-edge.spec.mjs` — `idle` trên trang thật, `navigation` qua link thật, chất
  lượng message khi gọi sai, và select 250 option.

Kết quả đo:

```
wait   fast 0ms (đã có) | missing 705ms (hạn 700) | text 1ms
select  250 option → snapshot 50 + optionsTruncated, chọn được value ngoài danh sách đã cắt
fullPage 12335px trên MDN; PDF 1.12 MB
idle  844ms với quietMs 500, inFlight 0
```

### Ba lỗi thật, tìm bằng cách chạy trên trang thật

1. **`page_wait_for` kind `navigation` báo `ok: true` khi không có navigation nào.**
   Click một anchor trong trang (Wikipedia "Contents"), URL không đổi, `changed: false` — mà tool
   vẫn ok, vì phần chờ trong trang chỉ kiểm `readyState === 'complete'`, và trang không đi đâu thì
   đã "complete" từ đầu. Giờ: so **documentId** do `chrome.webNavigation` trả, thêm tham số
   `sinceDocumentId` để caller truyền documentId nó thấy trước khi click; không có document mới →
   `ok:false, timedOut:true` kèm lời giải thích rằng anchor trong trang không tạo document.

2. **`page_click` báo đúng tên ref trong khi click trúng element khác.** Hai link chồng nhau (đời
   thật: sticky bar, cookie banner) — toạ độ đúng, báo cáo sai. Giờ `hitTarget` lấy mẫu tới 7 điểm
   trong phần nhìn thấy của element và dùng điểm đầu tiên chạm được nó; chỉ từ chối khi **không
   điểm nào** chạm tới, và khi đó nêu tên element đang che.

   Bản đầu của phép kiểm này quá chặt: từ chối một link Wikipedia bị header che *một phần* nhưng
   phần còn lại click được. Một lời từ chối chặn một click vốn chạy được cũng là sai.

3. **`page_type` vào ô bị che trả `ok: true` và không gõ được gì.** Click trúng overlay, ô giữ
   nguyên rỗng, kết quả vẫn nói thành công. Giờ dùng cùng `hitTarget` và từ chối trước khi click.

4. **Walker phát ref cho element `visibility:hidden`.** Đo trên Wikipedia: 151 dòng trong một
   snapshot có ref nhưng không ai click được — link trong sidebar đang thu gọn, có box, `visibility:
   hidden`. Tệ hơn: `checkVisibility()` đã được **đo rồi bỏ qua**. Giờ kết quả đó được dùng:
   `checkVisibility() === false` → không ref, `hidden: true`, đếm vào `skipped.notVisible`.

   Đây là gốc rễ của cả 2 và 3 ở trên: `page_click` báo trúng một link mà `elementFromPoint` trả
   về banner phía sau, vì link đó thật ra không nhìn thấy. Sửa gốc rễ xong thì phép kiểm điểm chạm
   cũng hết báo sai.

5. **Hit-test đo sai không gian toạ độ trong iframe.** Hai gate `G-Frame` đỏ ngay sau khi thêm phép
   kiểm điểm chạm: `elementFromPoint` trên top document trả về chính thẻ `<iframe>`, nên một nút
   trong frame trông như bị phần tử của trang cha che; và toạ độ mẫu là của frame trong khi
   `Input.dispatchMouseEvent` nhận pixel của top frame. Sửa: lấy mẫu trên `target.ownerDocument`,
   rồi cộng chuỗi offset frame trước khi trả toạ độ — cùng phép cộng `resolveRef` đã làm.

### Hai cải thiện về message

- Ref không tồn tại từng báo `"collected"` (đọc như thể từng có gì đó ở đó). Giờ là
  `"not in the current snapshot (N refs in it); refs are issued per snapshot"`, tách khỏi
  `collected` / `detached` / `document-changed`.
- Lỗi "label không tồn tại" từng dài **1470 ký tự** khi select có 250 option — với một agent thì đó
  là ngân sách context bị đốt để đọc tên option. Giờ 12 option + `and N more`: 523 ký tự, đo lại.

### Gate mới

`tests/e2e/hit-target.spec.mjs` (G-HitTarget): che toàn phần → từ chối và nêu tên; che một phần →
vẫn click được ở điểm chạm tới; `pointer-events:none` → không cản; `page_type` trên ô bị che →
từ chối, trên ô bình thường → gõ được.

`tests/e2e/visibility.spec.mjs` (G-Visible): `visibility:hidden` và `opacity:0` → có dòng, không
ref, `hidden: true`; `display:none` → có dòng, không ref (luật cũ cho element không có box);
element bình thường vẫn có ref; `skipped.notVisible` đếm đúng.
