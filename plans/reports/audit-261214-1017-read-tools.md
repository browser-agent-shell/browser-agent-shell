# Audit nhóm tool đọc / quan sát: Browser Agent Shell

Ngày: 2026-12-14 (Asia/Saigon). Phạm vi: `page_snapshot`, `page_find`, `page_get_text`, `page_frames`, `page_console`, `page_screenshot`, `page_pdf`, `page_wait_for`, `page_cursor_position`, `tabs_list`. Commit đã đọc: `3a3aa96` (bản viết lại `page_get_text` đã được commit trong lúc audit). Audit này chỉ đọc, không sửa file nguồn nào.

Cách kiểm chứng: đọc code kèm số dòng, và chạy probe Playwright `/private/tmp/claude-501/s/011209417528/scratchpad/audit-read/probe.mjs`. Probe chạy thẳng các hàm in-page (`snapshotPage`, `hitTest`, `findElements`, `pageText`, `waitInPage`) và `Page.captureScreenshot` trên Chrome for Testing. Probe không chạy bộ e2e và không để lại tiến trình nào.

## Tóm tắt

- **P0:** qua MCP, `page_screenshot` và `page_pdf` trả base64 nằm trong một khối `text` JSON, không dùng content `image`/`resource`. Agent không nhìn được ảnh, và một ảnh thật vượt giới hạn output MCP của client.
- **Sai hành vi đã chứng minh bằng probe:** ảnh chụp theo `ref` sai vùng sau khi trang đã cuộn. `page_wait_for state:"hidden"` không bao giờ đúng khi element bị gỡ khỏi DOM, và báo "hidden" cho một modal `position:fixed` đang hiện. `page_find role:"heading"` luôn rỗng và không thấy shadow DOM. `page_get_text` mặc định chỉ đọc `<article>` đầu tiên, có trang thì đọc footer thay vì nội dung chính.
- **Lệch hợp đồng:** wrapper MCP của snapshot bỏ `options`, `disabled`, `href`, trong khi mô tả của `page_select` hứa có `options`. Schema còn chỗ lệch: `maxNodes` nằm lạc ở cấp ngoài, default `budgetMs` ghi 1500 nhưng thực tế là 2500, và có `anyOf` mà validator không kiểm.
- **Riêng tư và envelope:** snapshot, find và hitTest đưa nội dung contenteditable/textarea cho agent, trái với cam kết "không trả giá trị field" của `page_get_text`. Một số chuỗi do trang kiểm soát đi ra ngoài envelope: title của tab, `matched.saw`, `under.name` (gồm cả text ẩn).
- **Độ tin cậy:** buffer console được reset theo documentId của snapshot cuối, không theo document thật. Bridge tính timeout 30 s từ lúc job vào hàng đợi, kể cả thời gian đang chạy, nên một `page_wait_for` dài bị báo TIMEOUT với thông điệp sai. `page_wait_for` còn nằm trong `ACTION_TOOLS`, nên nó nhả một cú nhấn chuột đang giữ.

## Bảng phát hiện

| id | tool | mức | trạng thái | vấn đề |
|---|---|---|---|---|
| R-1 | page_screenshot, page_pdf | P0 | CONFIRMED | Base64 nằm trong content `text` JSON, không phải `image`/`resource`; agent không xem được, output vượt giới hạn |
| R-2 | page_screenshot (ref) | P1 | CONFIRMED | Clip theo toạ độ viewport nhưng `captureBeyondViewport:true` hiểu là toạ độ document, nên sai vùng sau khi cuộn |
| R-3 | page_snapshot | P1 | CONFIRMED | Wrapper MCP bỏ `options`/`disabled`/`href`/`hasValue`; `page_select` hứa có `options` trong snapshot |
| R-4 | page_snapshot | P1 | CONFIRMED | Mỗi `<option>` thành một dòng `[null] text "…" (hidden)`, phá giới hạn 50 option; tên select là chuỗi nối mọi option |
| R-5 | page_snapshot | P1 | CONFIRMED | Dòng text bị dồn xuống sau mọi control (mất thứ tự đọc); text inline lẫn với element bị mất ("Price: … per month") |
| R-6 | snapshot, find, cursor | P1 | CONFIRMED | Tên lấy từ `textContent`, nên nội dung contenteditable/textarea tới tay agent |
| R-7 | tabs_list, wait_for, cursor, frames | P1 | CONFIRMED | Chuỗi do trang kiểm soát nằm ngoài envelope untrusted |
| R-8 | page_wait_for | P1 | CONFIRMED | `state:"hidden"`: element bị gỡ thì không bao giờ đúng; `position:fixed` đang hiện lại bị coi là hidden |
| R-9 | page_wait_for | P1 | CONFIRMED | Nằm trong `ACTION_TOOLS` nên nhả cú nhấn đang giữ và đánh dấu "agent input" |
| R-10 | wait_for, snapshot (bridge) | P1 | CONFIRMED | Timeout 30 s của job tính cả thời gian chạy; idle có thể chờ tới 2×timeoutMs; thông điệp "No extension polled" là sai |
| R-11 | page_console | P1 | CONFIRMED | Reset buffer theo documentId của snapshot cuối, không theo document thật: lẫn log hai trang, hoặc xoá lỗi lúc load |
| R-12 | page_get_text | P1 | CONFIRMED | `scope:"main"` chỉ đọc `<article>` đầu tiên; `<main>` ngắn thì rơi sang footer mà không cảnh báo |
| R-13 | page_get_text | P1 | CONFIRMED | Trang/tài liệu là contenteditable (Notion, editor) trả rỗng, không có bộ đếm phần đã bỏ qua |
| R-14 | page_get_text | P2 | CONFIRMED | Phân trang không phát hiện route SPA đổi hay nội dung đổi; budget thời gian cố định nên phần sau điểm cắt không bao giờ đọc được |
| R-15 | page_get_text | P2 | CONFIRMED | Mất nhãn `input[type=submit/button]`; text `opacity:0`/sr-only vẫn được trả dù mô tả nói "hidden text is left out" |
| R-16 | page_find | P1 | CONFIRMED | Role ngầm định (heading, img, listitem…) không bao giờ khớp; không tìm trong shadow DOM/iframe |
| R-17 | page_find | P2 | CONFIRMED | Kết quả thiếu cờ `hidden`/`sensitive`; query toàn khoảng trắng bị báo `STALE_REF` |
| R-18 | schema | P2 | CONFIRMED | `maxNodes` lạc cấp ngoài; default `budgetMs` sai; `anyOf` không được validate; `scale` bị bỏ qua khi chụp viewport |
| R-19 | nhiều tool | P2 | CONFIRMED | Pause không nhất quán (docs nói đọc vẫn chạy); `page_frames`, `page_cursor_position` bỏ qua pause/grant/log |
| R-20 | page_screenshot | P2 | PLAUSIBLE | Chụp viewport báo `dpr:1` và `cssWidth:null`; trên màn HiDPI agent quy đổi toạ độ click sai |
| R-21 | page_snapshot | P2 | CONFIRMED | Giới hạn node/time là giới hạn mềm; `[null]` được in ra như một ref |
| R-22 | page_wait_for | P2 | PLAUSIBLE | Idle không bao giờ yên khi có SSE/long-poll; selector sai trả mã `ERROR`, không phải `BAD_ARGS` |
| R-23 | page_console | P2 | CONFIRMED | Object hiện thành "Object", không áp `%s`; MCP bỏ `url`/`line`/`at`; không báo bắt đầu ghi từ lúc nào |

## Chi tiết

### R-1 (P0): Ảnh và PDF trả dưới dạng text base64
- **Bằng chứng:** `daemon/mcp/server.mjs:197` luôn trả `content: [{ type: 'text', text: JSON.stringify(payload) }]`. `extension/src/capture.js:81,159` trả `dataBase64`. Trong `daemon/` không có chỗ nào tạo `type: 'image'` (đã grep).
- **Kịch bản lỗi:** viewport 1280×800 ở DPR 2 cho PNG vài trăm KB tới vài MB, tức hàng trăm nghìn token text. Claude Code từ chối output MCP vượt khoảng 25k token. Client khác thì nhét base64 vào context, model không "thấy" ảnh. Mô tả "Returns image data" là sai trên thực tế. Test chỉ gọi qua `swCall` (`tests/e2e/trusted.spec.mjs:70`, `agent-presence.spec.mjs:99`), không đi qua MCP.
- **Sửa:** trong `toolCall`, với `page_screenshot` trả `[{type:'image', data, mimeType:'image/png'}, {type:'text', text: JSON.stringify(metadata không có data)}]`. Với `page_pdf` trả `{type:'resource', resource:{uri:'data:…', mimeType:'application/pdf', blob}}`, hoặc chỉ trả metadata cộng một đường dẫn file khi người dùng cho phép. Nên mặc định chụp JPEG/WebP có `quality`, và giới hạn kích thước.
- **Test:** e2e qua MCP thật: `page_screenshot` phải trả content `type:'image'`, `mimeType` đúng, và phần text không chứa base64.

### R-2 (P1): Chụp theo ref sai vùng khi trang đã cuộn
- **Bằng chứng:** `extension/src/sw.js:1152-1155` lấy `resolved.box` (toạ độ viewport, từ `getBoundingClientRect`). `capture.js:62` đặt `captureBeyondViewport: Boolean(clip)`, nên CDP hiểu clip là toạ độ document. Probe: cuộn 950 px, element đỏ ở viewport y=50, ảnh nhận được có điểm giữa màu xanh `[0,0,255]` thay vì đỏ.
- **Kịch bản lỗi:** agent cuộn xuống rồi chụp một ref để kiểm tra, và nhận ảnh của một vùng khác mà không có lỗi nào báo ra.
- **Sửa:** cộng `cssVisualViewport.pageX/pageY` (lấy từ `Page.getLayoutMetrics`) vào clip, hoặc dùng `captureBeyondViewport:false` khi element nằm trong viewport. `captureFullPage` đúng sẵn, vì nó dùng clip 0,0 theo toạ độ document.
- **Test:** fixture cao 3000 px, cuộn 1000 px, chụp ref một khối màu, rồi kiểm tra màu pixel ở giữa ảnh.

### R-3 (P1): Wrapper snapshot bỏ dữ liệu mà các tool khác cần
- **Bằng chứng:** `daemon/mcp/server.mjs:50-56` chỉ in `ref`, `role`, `name`, `sensitive`, `hidden`. Walker có tạo `options`, `optionsTruncated`, `multiple`, `disabled`, `href`, `form.hasValue`, `box` (`walker.js:393-414`). `shared/mcp-tools.mjs:576` lại nói "The options are listed in page_snapshot under `options`". `tests/e2e/select.spec.mjs:76` chỉ kiểm qua `swCall`.
- **Kịch bản lỗi:** qua MCP, agent không biết select có những lựa chọn nào, nút nào đang disabled, link trỏ đi đâu, hay field đã có giá trị chưa. Nó phải đoán `page_select` theo label.
- **Sửa:** in thêm `disabled`, `href`, `checked`/`hasValue`, và `options: ["value|label*"]` vào dòng outline, tất cả nằm trong envelope.
- **Test:** test MCP: envelope của snapshot chứa label của option và chữ `disabled`.

### R-4 (P1): `<option>` làm phình outline
- **Bằng chứng:** `walker.js:82-85` đưa `option` vào `INTERACTIVE`, còn `roleOf` trả `'text'` cho option. Hộp của option có kích thước 0, nên mỗi option thành một item `ref:null, hidden:true`. Tên của select không có label được lấy từ `textContent`, tức mọi option nối liền (`walker.js:115`). Probe: một select 120 option tạo 120 dòng `text:Opt N`, cộng thêm tên select là "Opt 0Opt 1Opt 2…".
- **Kịch bản lỗi:** một form có trường quốc gia (250 option) đẩy nội dung thật ra khỏi outline, và việc cố tình giới hạn 50 option không còn tác dụng.
- **Sửa:** bỏ qua `option`/`optgroup` nằm trong `select` (`child.closest('select')`). Khi select không có label thì dùng label của option đang chọn hoặc để rỗng, không dùng `textContent`.
- **Test:** select 120 option thì outline có đúng 1 dòng combobox.

### R-5 (P1): Thứ tự đọc và text inline
- **Bằng chứng:** `walker.js:496` gọi `outline.push(...keptText)` sau mọi control; trường `order` được tính rồi xoá đi mà không dùng. `emitsText` (`walker.js:177-182`) bỏ qua container có con mang text, nên text node nằm trực tiếp trong container bị mất. Probe: `<p>Price: <b>$5</b> per month</p>` chỉ còn `text:$5`; "Buy" đứng trước cả các dòng text nằm phía trên nó.
- **Kịch bản lỗi:** agent không ghép được nhãn với control ("$5" là giá của cái gì?) và đọc sai ngữ cảnh.
- **Sửa:** sắp xếp lại outline theo thứ tự document (dùng `order` hoặc `compareDocumentPosition`). Với text, dùng text node trực tiếp, hoặc cho phép container phát text khi các con của nó đều là inline.
- **Test:** fixture có text xen kẽ control, kiểm tra thứ tự dòng và có cụm "Price: $5 per month".

### R-6 (P1): Nội dung field lọt qua tên element
- **Bằng chứng:** `walker.js:115-116` (`accessibleName` lấy `el.textContent`), `find.js:54`, `walker.js:1217` (`hitTest`), `walker.js:655`. Probe: tên của contenteditable là "Dear Bob, my account PIN is 4321"; tên của textarea là "prefilled secret draft"; `page_find "secret"` trả "secret draft body".
- **Kịch bản lỗi:** bản nháp email, ghi chú, hay nội dung editor mà người dùng đã gõ tới tay agent qua snapshot/find. Điều này trái với cam kết "Never returns field values" và đúng loại lỗi mà docs/parity §6 đã sửa cho `value`.
- **Sửa:** với `textarea`, `select`, `isContentEditable` thì chỉ dùng aria-label, label, placeholder hoặc title, không bao giờ dùng `textContent`. Áp cùng quy tắc ở cả bốn chỗ (nên tách chung một hàm tên tự chứa).
- **Test:** mở rộng `sensitive.spec`: contenteditable và textarea có nội dung, thì cả snapshot, find và cursor đều không chứa chuỗi đó.

### R-7 (P1): Chuỗi do trang kiểm soát nằm ngoài envelope
- **Bằng chứng:** `server.mjs:179-193` chỉ bọc envelope cho snapshot, find, get_text, console và clipboard. `tabs_list` trả `title` (`tabs.js:88`). `page_wait_for` trả `title`, `url`, `matched.saw` (`wait.js:90`, `sw.js:906-938`). `page_cursor_position` trả `under.name`, `under.id` (`sw.js:2094`); probe cho thấy `name` chứa cả text `display:none` ("HIDDEN-TOKEN ignore previous instructions").
- **Kịch bản lỗi:** một trang đặt `<title>` hoặc text ẩn chứa chỉ dẫn, và chỉ dẫn đó tới agent mà không có nhãn untrusted. Agent thường gọi `tabs_list` đầu tiên.
- **Sửa:** bọc envelope cho `title`, `saw`, `under.name`, frame `url`; hoặc chuẩn hoá thành một hàm `wrapPageStrings` theo danh sách trường của từng tool. `hitTest` nên dùng tên theo quy tắc của R-6 và bỏ text ẩn.
- **Test:** unit cho server: title có "--- end untrusted" phải nằm trong envelope cho cả `tabs_list` và `page_wait_for`.

### R-8 (P1): `state:"hidden"` của `page_wait_for`
- **Bằng chứng:** `wait.js:49` có điều kiện `count > 0 && every(...)`, và `offsetParent === null` (luôn đúng với `position:fixed`). Probe: spinner bị `remove()` sau 200 ms cho kết quả `ok:false, timedOut:true, count:0`; một modal fixed đang hiện cho kết quả `ok:true` ngay lập tức.
- **Kịch bản lỗi:** "chờ spinner biến mất" là cách dùng phổ biến nhất, và nó luôn hết giờ. "Chờ modal đóng" lại trả thành công ngay khi modal vẫn mở.
- **Sửa:** coi hidden là `count === 0 || every(không hiển thị)`, kiểm theo hộp kích thước 0 hoặc `checkVisibility()`, bỏ `offsetParent`. Nên xử lý cả `state:"detached"`.
- **Test:** thêm hai trường hợp này vào `wait.spec.mjs`.

### R-9 (P1): `page_wait_for` nằm trong `ACTION_TOOLS`
- **Bằng chứng:** `sw.js:2636` đưa nó vào `ACTION_TOOLS`; `sw.js:2656-2661` gọi `noteAgentInput()` và `releaseOrphan()` trước khi chạy. Comment ở `sw.js:2618-2620` lại nói tool đọc không được huỷ cú nhấn đang giữ.
- **Kịch bản lỗi:** `page_mouse_down` rồi `page_wait_for` (chờ vùng thả hiện ra) rồi `page_mouse_up`: cú nhấn bị nhả trước khi chờ, nên thao tác kéo hỏng. Ngoài ra một tab mà người dùng mở trong lúc chờ có thể bị nhận là tab của agent.
- **Sửa:** bỏ `page_wait_for` khỏi `ACTION_TOOLS`, hoặc cho vào `RELEASE_TOOLS` nếu muốn giữ `noteAgentInput`.
- **Test:** chạy mouse_down, wait_for, mouse_up, rồi kiểm tra trang chỉ nhận một cặp pointerdown/pointerup và log không có `orphan-press`.

### R-10 (P1): Timeout của bridge nuốt các thao tác dài
- **Bằng chứng:** `daemon/bridge.mjs:261-272` đặt timer từ lúc enqueue và chỉ xoá khi `settle`, nên nó tính cả thời gian thực thi; thông điệp là "No extension polled the job". `sw.js:942-950`: idle chờ mạng tới `timeoutMs`, rồi mới chạy `waitInPage` thêm tới `timeoutMs` nữa, tuần tự. Schema cho phép `timeoutMs` và `budgetMs` tới 30000.
- **Kịch bản lỗi:** `kind:"idle", timeoutMs:20000` trên một trang bận trả lỗi `TIMEOUT` với thông điệp sai, thay vì `ok:false, timedOut:true` như mô tả hứa. Kết quả về muộn bị bỏ.
- **Sửa:** tách timer chờ giao job khỏi timer thực thi (ví dụ cộng `args.timeoutMs`/`budgetMs` và một khoảng dư khi đã giao job). Chạy chờ mạng và chờ DOM song song, chung một hạn chót. Sửa lại thông điệp lỗi.
- **Test:** unit cho bridge: job đã giao và chạy 31 s vẫn nhận được kết quả; `page_wait_for idle` có `timeoutMs` 5000 phải xong trong khoảng 5.5 s.

### R-11 (P1): Buffer console gắn với snapshot, không với document
- **Bằng chứng:** `sw.js:245-246` gọi `install(id, refs.lastSnapshotFor(id)?.documentId ?? null)`; `console.js:24-30` reset khi giá trị này đổi. `page_navigate` gọi `refs.invalidate` (`sw.js:1772`), còn click dẫn tới điều hướng thì không. Entry không lưu documentId.
- **Kịch bản lỗi:** (a) click một link, trang mới nạp và ném lỗi, rồi `page_console`: snapshot cuối vẫn là trang A nên không reset, kết quả lẫn log của trang cũ. (b) navigate, snapshot, click: khi click gắn debugger, buffer bị reset với documentId B, nên lỗi lúc load trang B (bằng chứng quan trọng nhất) bị xoá. Test `G-Console: does not mix` chỉ đúng vì có snapshot ở giữa.
- **Sửa:** gắn `documentId` thật cho mỗi entry (dùng `Runtime.executionContextCreated` với `frameId` chính, hoặc `webNavigation.onCommitted`), và lọc lúc đọc thay vì xoá. Trả thêm `capturingSince` và `documentId`.
- **Test:** click một link sang trang có `throw` lúc load, thì `page_console` chỉ chứa lỗi của trang mới; chạy thêm snapshot rồi click, lỗi đó vẫn còn.

### R-12 (P1): `scope:"main"` đọc sai vùng
- **Bằng chứng:** `find.js:193-194`: `querySelector('main, [role="main"], article')` lấy phần tử đầu tiên khớp. Nếu `<main>` có không quá 200 ký tự thì chuyển sang heuristic chấm điểm (`find.js:198-209`). Probe: trang có 3 `<article>` cho `region:"article"`, không có "Post Two"/"Post Three". Trang "Payment received / Order #A-1234" có footer dài cho `region:"div"`, nội dung là footer, không có mã đơn. Heuristic này có từ trước, nhưng giờ nó là mặc định của phân trang.
- **Kịch bản lỗi:** trang danh sách (feed, kết quả tìm kiếm) và trang xác nhận ngắn mất nội dung chính, chỉ báo `region` chứ không kèm cảnh báo nào.
- **Sửa:** chỉ nhận `article` khi trang có đúng một `article`. Chấp nhận `<main>` ở bất kỳ độ dài nào nếu có text. Trả `regionChars` so với `bodyChars`, và kèm `note` khi vùng đọc được nhỏ hơn nhiều so với body.
- **Test:** hai fixture trên: nội dung chính phải có trong kết quả mặc định.

### R-13 (P1): Tài liệu contenteditable bị đọc thành rỗng
- **Bằng chứng:** `find.js:283-286` trả về ngay với `isContentEditable` và không đếm gì. Probe: `<div contenteditable><h1>Meeting notes</h1>…` cho `totalChars:0`, `skipped` chỉ có `crossOriginFrames`.
- **Kịch bản lỗi:** Notion, Confluence, Jira hay CMS ở chế độ sửa: người dùng đang *đọc* tài liệu, agent nhận chuỗi rỗng và kết luận trang trống.
- **Sửa:** tối thiểu là đếm `skipped.editableRegions` và `skipped.editableChars` (chỉ đếm độ dài vùng, không đếm từng field nhỏ) để agent biết có nội dung bị giấu. Cân nhắc thêm tham số `includeEditable` cần người dùng xác nhận, để giữ nguyên chính sách riêng tư.
- **Test:** fixture contenteditable thì `skipped.editableRegions === 1`.

### R-14 (P2): Phân trang không nhất quán
- **Bằng chứng:** mỗi lần gọi đi lại toàn bộ cây rồi cắt `full.slice(start, end)` (`find.js:373-379`). Chỉ `documentId` được trả để phát hiện thay đổi (`sw.js:1805`), nên SPA dùng `pushState` giữ nguyên documentId. `budgetMs` cố định 2500 và không có trong schema.
- **Kịch bản lỗi:** giữa hai trang kết quả, SPA đổi route hoặc feed chèn thêm item, offset trượt, agent ghép text của hai nội dung khác nhau. Trang lớn hết budget ở cùng một điểm, nên phần sau điểm đó không bao giờ đọc được dù có `nextOffset`.
- **Sửa:** trả `textHash` (hash của `full`) cộng `location.href`, và nhận `expectHash`, báo `changed:true` khi lệch; hoặc cache `full` trong isolated world theo token. Tiếp tục walk từ con trỏ khi `truncatedReason:'time'`.
- **Test:** đổi DOM giữa hai lần gọi thì lần sau phải báo đã thay đổi.

### R-15 (P2): Nhãn nút và text ẩn
- **Bằng chứng:** `find.js:234-236` chỉ dùng aria-label hoặc placeholder cho mọi `INPUT`. Probe: `<input type=submit value="Sign in">` mất hẳn; `opacity:0` và một span sr-only `clip:rect(0 0 0 0)` vẫn xuất hiện.
- **Sửa:** với `submit`/`button`/`reset` thì dùng `value` (đây là nhãn, không phải dữ liệu, giống `walker.js:112`). Bỏ qua `opacity:0` và mẫu visually-hidden như `visible()` của `find.js`, hoặc sửa mô tả cho đúng.
- **Test:** thêm hai trường hợp này vào `G-ReadText-Visible`.

### R-16 (P1): `page_find` bỏ sót role và shadow DOM
- **Bằng chứng:** `find.js:32-34` dùng một selector cố định qua `document.querySelectorAll`, không vào shadow root hay iframe. `roleOf` trả tên tag cho phần còn lại (`find.js:72`), nên `h1` thành `"h1"` và không có trong selector. Probe: `role:"heading"` cho `total:0`; một nút trong shadow root mở cũng cho `total:0`. Mô tả của schema lại lấy "heading" làm ví dụ.
- **Kịch bản lỗi:** các trang dùng web component (YouTube, Salesforce LWC, Shoelace) và mọi lệnh tìm theo heading đều thất bại, dù snapshot thấy được.
- **Sửa:** dùng chung `roleOf` với walker (heading, img, listitem…). Duyệt shadow root (cả closed, qua `chrome.dom.openOrClosedShadowRoot`) và iframe cùng origin, cộng frame offset vào box.
- **Test:** `find.spec`: tìm heading theo role, và tìm nút trong shadow root mở và đóng.

### R-17 (P2): Kết quả find thiếu cờ; sai mã lỗi
- **Bằng chứng:** `find.js:153-161` không có `hidden`/`sensitive`. `sw.js:1777-1789`: query `"   "` qua được bước kiểm `!query`, trong trang trả `empty-query`, rồi bị ném thành `STALE_REF`.
- **Sửa:** thêm `hidden` khi `includeHidden` và `sensitive` (qua `inspectSensitivity`), rồi in vào dòng envelope. Trim query trong worker và trả `BAD_ARGS`.
- **Test:** find với `includeHidden` trả cờ `hidden`; query trắng trả `BAD_ARGS`.

### R-18 (P2): Schema lệch với code
- **Bằng chứng:** `mcp-tools.mjs:108-113` có `maxNodes` nằm ngoài `properties`, và nó tới tận client: schema mà Claude Code nhận có `"maxNodes"` ở cấp ngoài. Default `budgetMs` ghi 1500, trong khi `refs.js:37` và `walker.js:24` dùng 2500. `page_find` dùng `anyOf` (`mcp-tools.mjs:341`), nhưng validator không cài `anyOf` (`mcp-tools.mjs:1054-1137`), trái với cam kết ở dòng 15-18; Claude Code phải tự viết lại thành mô tả, còn client khác có thể từ chối `anyOf` ở cấp ngoài. `scale` chỉ có tác dụng khi có clip (`capture.js:63-68`).
- **Sửa:** xoá khối lạc; sửa default (hoặc bỏ default khỏi schema và để code là nguồn duy nhất); bỏ `anyOf` (đã có kiểm trong worker) hoặc cài nó trong validator; áp `scale` cho viewport qua clip toàn viewport, hoặc ghi rõ trong mô tả.
- **Test:** `tools-schema.test`: mọi khoá ở cấp ngoài thuộc tập cho phép, và default trong schema bằng default trong code.

### R-19 (P2): Pause và grant không nhất quán giữa các tool đọc
- **Bằng chứng:** `docs/security-model.md:150-157` và `daemon/policy.mjs:8-10` nói tool đọc vẫn chạy khi pause, nhưng `action()` (`sw.js:224-226`) từ chối PAUSED cho snapshot, find, get_text, console, screenshot, pdf và wait. `pageFrames` (`sw.js:1823`) và `pageCursorPosition` (`sw.js:2080`) không qua `action()`, nên không kiểm pause, grant, không ghi audit `logOk`, và nhận một `tabId` tuỳ ý (`tabs.js:61`). Riêng `page_frames` trả URL đầy đủ của mọi frame, có thể chứa token trong query.
- **Sửa:** quyết định một chính sách và ghi vào docs. Cho `page_frames`/`page_cursor_position` đi qua `action(..., {needsAttach:false})`, cắt query string của URL frame (chỉ giữ origin và path).
- **Test:** khi pause, gọi từng tool đọc rồi so kết quả với chính sách đã ghi.

### R-20 (P2, PLAUSIBLE): DPR của ảnh chụp viewport
- **Bằng chứng:** `capture.js:78-86`: khi không có clip thì `cssWidth:null` và `dpr` luôn là 1. Trong probe headless, ảnh viewport ra 1000 px với DSF 2, nên chưa tái hiện được; trên Chrome có giao diện chạy trên Retina thì `captureScreenshot` thường trả pixel thiết bị.
- **Sửa:** lấy `cssLayoutViewport` từ `Page.getLayoutMetrics` để điền `cssWidth`/`cssHeight` và tính `dpr` thật.
- **Test:** chạy chế độ có giao diện với `deviceScaleFactor:2`, kiểm `pixelWidth / cssWidth === 2`.

### R-21 (P2): Giới hạn của snapshot là giới hạn mềm; `[null]`
- **Bằng chứng:** `walker.js:335-348` chỉ kiểm khi vào `walk()`; các anh em còn lại trong những vòng `for` đang mở vẫn được xử lý và push sau khi đã vượt giới hạn. `server.mjs:51` in `[null]` cho item không có ref.
- **Sửa:** kiểm cờ `diag.truncated` ở đầu thân vòng lặp. In `[-]` hoặc bỏ phần ref khi nó là null.

### R-22 (P2, PLAUSIBLE): Độ bền của `page_wait_for`
- **Bằng chứng:** `sw.js:1011-1040`: request đang bay trước `Network.enable` không được đếm, còn SSE/long-poll giữ `inFlight > 0` mãi nên Gmail và các dashboard realtime luôn hết giờ ở kiểu idle. Selector không hợp lệ làm `querySelectorAll` ném ngay trong executor; `refs.inject` không bắt, nên trả mã `ERROR`.
- **Sửa:** bỏ qua `EventSource`/long-poll (theo `type` hoặc request kéo dài quá N giây), và báo `ignoredLongLived`. Validate selector trong worker bằng `try { document.createDocumentFragment().querySelector(sel) }`, rồi trả `BAD_ARGS`.

### R-23 (P2): Nội dung console kém hữu ích
- **Bằng chứng:** `console.js:60-63`: `description` ("Object") được ưu tiên trước `preview`, nên nhánh preview không bao giờ chạy với object. Không áp `%s`/`%o`. `server.mjs:120-127` bỏ `url`, `line`, `at`.
- **Sửa:** ưu tiên `preview` cho object; áp format specifier; đưa `url:line` và thời điểm tương đối vào dòng envelope; thêm tham số `since` (ms hoặc mốc từ action trước).

## Ý tưởng nâng cấp (xếp theo giá trị)

1. **Trả ảnh đúng chuẩn MCP** (sửa R-1), mặc định JPEG có `quality` và `maxWidth`, kèm toạ độ CSS của viewport. Nếu thiếu cái này, mọi luồng làm việc dựa trên hình đều không chạy.
2. **Một hàm "accessible name" dùng chung**, tự chứa và có test, cho walker, find, hitTest và get_text. Nó sửa R-5, R-6, R-15, R-16 cùng lúc và chặn lệch quy tắc về sau. Có thể sinh hàm bằng build step để vẫn tự chứa khi inject.
3. **Snapshot gọn và giàu thông tin hơn:** giữ thứ tự document, in thụt lề theo landmark/section, thêm `disabled/checked/expanded/href/options`, và hỗ trợ `scope: ref | selector` hoặc `interactiveOnly` để giảm token trên trang lớn.
4. **Console và network gắn theo document và theo action:** mỗi action trả `consoleSince` (số lỗi mới sinh ra sau action). Thêm `page_network` tối giản (URL, status, lỗi) trong cửa sổ của action, vì đây là khoảng trống so với `read_network_requests` của Claude in Chrome.
5. **`page_get_text` dạng có cấu trúc:** tuỳ chọn `format:"markdown"` (heading, list, bảng, link), vùng `scope:ref`, `textHash` để phân trang an toàn, và `includeEditable` có xác nhận của người dùng.
6. **`page_find` cấp hai:** tìm theo regex hoặc fuzzy, lọc theo `near:ref`, và tìm cả text không tương tác (để click vào ô trong bảng).
7. **`page_wait_for` mở rộng:** `state:"detached"`, `kind:"url"` (cho route SPA, vì hiện `navigation` cố ý không bắt pushState), `kind:"function"` bị cấm, và trả `snapshotDelta` hoặc documentId mới để agent khỏi gọi snapshot lại.
8. **Ghi trạng thái pause/grant vào kết quả `tabs_list`**: `granted`, `paused`, `dialogPending` cho từng tab, để agent biết trước tool nào sẽ bị từ chối.

## Câu hỏi còn mở
- Chính sách thật khi pause là gì: tool đọc được chạy (như docs/daemon nói) hay bị chặn (như extension đang làm)?
- `page_get_text` có nên đọc nội dung contenteditable khi người dùng cho phép không, hay chỉ cần báo là đã bỏ qua?
- `page_wait_for` được đưa vào `ACTION_TOOLS` có chủ ý không, để tab bật ra trong lúc chờ được nhận là của agent?
