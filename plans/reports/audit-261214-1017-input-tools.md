# Audit các tool input/action của Browser Agent Shell

Ngày: 2026-12-14 (Asia/Saigon). Phạm vi: page_navigate, page_click, page_type, page_key, page_hold_key, page_drag, page_scroll, page_mouse_down/up/move, page_select, page_upload, page_drop_files, page_download, page_clipboard, page_dialog, page_auth, page_permission, page_batch. Chỉ đọc, không sửa mã nguồn. Các script chứng minh nằm ở `/private/tmp/claude-501/s/011209417528/scratchpad/audit-input/` (`probe1.mjs`, `probe-keys2.mjs`, `probe-auth.mjs`, `probe-label.mjs`), chạy trên Chrome for Testing headless, không cài extension và chỉ dùng server cục bộ.

## Tóm tắt

Có hai lỗi P0. Thứ nhất, `page_type` gõ được vào ô mật khẩu nếu agent truyền ref của `<label>` thay vì ref của ô nhập: bộ lọc chỉ xét phần tử được resolve, còn text thì đi vào phần tử đang có focus sau cú click. Thứ hai, phím Enter mà extension gửi đi (`rawKeyDown` không kèm `text`) không submit form, không xuống dòng và không kích hoạt button, nhưng `page_type` với `submit:true` vẫn báo `submitted:true`. Cả hai đều đã được chứng minh bằng script.

Nhóm P1 gồm các vấn đề sau. `page_auth` báo thành công khi sai mật khẩu và gửi credential sang origin khác sau redirect. Bộ lọc dữ liệu nhạy cảm không bao giờ đọc nội dung `<label>`. Phần tử trong shadow DOM bị từ chối vì "bị che bởi chính host của nó", còn phần tử trong iframe nằm dưới mép màn hình thì không click được. Bridge cắt mọi job sau 30 s, bất kể `timeoutMs` của tool. Ba tool chuột cấp thấp không phối hợp được với nhau, và `page_mouse_move` thực ra không nội suy. `page_type` vẫn gõ tiếp sau khi người dùng giành quyền hoặc bấm Pause. `page_clipboard` chạy trong main world của trang. Cuối cùng, mô tả tool và tài liệu hứa "luôn hỏi xác nhận", trong khi mặc định là `never`.

## Bảng phát hiện

| ID | Tool | Mức | Trạng thái | Vấn đề |
|---|---|---|---|---|
| I-1 | page_type | P0 | CONFIRMED | Gõ qua ref của `<label>` (hoặc wrapper) thì text vào ô password; không có kiểm tra phần tử thật sự nhận focus |
| I-2 | page_type, page_key, page_batch | P0 | CONFIRMED | Enter dạng `rawKeyDown` không submit, không xuống dòng, không bấm button, nhưng kết quả vẫn báo `submitted:true` |
| I-3 | page_auth | P1 | CONFIRMED | Sai mật khẩu vẫn trả `ok:true`; test e2e có thể đang pass vì một lý do khác |
| I-4 | page_auth | P1 | CONFIRMED | Credential được gửi cho bất kỳ origin nào phát challenge (redirect, proxy) |
| I-5 | sensitive (page_type) | P1 | CONFIRMED | Trường `label` và `aria-labelledby` không bao giờ được điền vào facts, nên ô CVV/thẻ chỉ được gắn nhãn bằng `<label>` lọt qua |
| I-6 | page_click, page_type | P1 | CONFIRMED | Phần tử trong open shadow root bị từ chối với lý do COVERED bởi chính host |
| I-7 | page_click, page_type, mouse_* | P1 | CONFIRMED | Phần tử trong iframe nằm dưới mép màn hình không được cuộn tới, rồi bị từ chối với thông báo "still outside after scrolling" |
| I-8 | mọi tool (bridge) | P1 | CONFIRMED | Job bị TIMEOUT sau 30 s tính từ lúc enqueue, kèm thông báo sai; extension vẫn chạy tiếp, nên agent retry sẽ làm hành động lặp lại |
| I-9 | page_mouse_down/move/up | P1 | CONFIRMED | `page_mouse_move` nhả nút đang giữ (cơ chế orphan) và gửi `buttons:0`, nên không thể kéo thủ công |
| I-10 | page_mouse_move | P1 | CONFIRMED | Không nội suy: biến `t` không được dùng, mọi bước đều đến đúng điểm đích |
| I-11 | page_type | P1 | CONFIRMED | Vòng gõ perKey và vòng xoá 500 Backspace không kiểm tra lease hay Pause |
| I-12 | page_type | P1 | CONFIRMED | Click tại `resolved.center` thay vì điểm hitTarget tìm được (và sau khi hitTarget đã cuộn); không đọc lại giá trị |
| I-13 | page_clipboard | P1 | CONFIRMED | `Runtime.evaluate` chạy trong main world, nên trang có thể hook để đọc hoặc sửa clipboard của người dùng |
| I-14 | page_click/type/dialog/batch, docs | P1 | CONFIRMED | Mô tả tool và `docs/security-model.md` hứa "luôn xác nhận", nhưng mặc định `submitConfirm:'never'` |
| I-15 | page_click, page_download, page_upload, page_batch | P2 | CONFIRMED | Khi bật xác nhận vẫn có đường vòng: click theo toạ độ, ref qua download/upload, `confirm:false`/`tabId` trong args batch; batch hỏi hai lần |
| I-16 | page_navigate | P2 | CONFIRMED | back/forward/reload không kiểm tra grant; không kiểm tra tab hiện tại; không giữ lease; trả kết quả trước khi tải xong |
| I-17 | page_click | P2 | PLAUSIBLE | Retry khi viewport đổi sẽ click lần hai nếu chính cú click gây ra resize (fullscreen, side panel) |
| I-18 | page_scroll | P2 | PLAUSIBLE | Phần xác minh bỏ sót scroller trong shadow DOM/iframe và giới hạn 60 phần tử, dẫn tới báo sai "không cuộn" rồi cuộn lần hai |
| I-19 | page_drag | P2 | PLAUSIBLE | HTML5 `draggable` không nhận `dragstart` từ mouse event CDP, nhưng kết quả vẫn `ok:true` |
| I-20 | page_key, page_hold_key | P2 | CONFIRMED/PLAUSIBLE | Thiếu Home/End/PageUp/PageDown/F-keys; `code` sai cho số và dấu câu; Cmd+A/C/V trên macOS không có tác dụng |
| I-21 | upload/drop/download/mouse_up/mouse_move/clipboard | P2 | CONFIRMED | Không gọi `holdLease`, nên vẫn hành động khi người dùng đang thao tác |
| I-22 | page_dialog | P2 | CONFIRMED | Lệnh arm áp dụng cho dialog kế tiếp bất kể loại, kể cả `beforeunload` |
| I-23 | page_select | P2 | CONFIRMED | Không kiểm tra nhạy cảm (`cc-exp-*`); `values` cộng dồn; thất bại giữa chừng vẫn để lại thay đổi |
| I-24 | page_upload, page_drop_files | P2 | CONFIRMED | Danh sách chặn thiếu profile Chrome, `.npmrc`, `.pem/.p12`; không resolve symlink |
| I-25 | audit (daemon) | P2 | CONFIRMED | `argsHash` băm cả `text` và `password` mà không có salt, tạo thành oracle để dò từ điển |
| I-26 | policy | P2 | CONFIRMED | `forgetApprovals` không bao giờ được gọi, nên phê duyệt ở chế độ `session` sống qua cả điều hướng |
| I-27 | page_batch | P2 | CONFIRMED | Kết quả từng bước bị bỏ (ví dụ `scrolled:false`); một bước có thể vượt deadline rất xa |
| I-28 | page_drop_files | P2 | PLAUSIBLE | Listener xác minh chỉ gắn ở top document, nên drop vào iframe bị báo thất bại; cờ đặt trong main world nên trang giả mạo được |

## Chi tiết

### I-1 (P0): page_type gõ vào ô password qua ref của label
- Bằng chứng: `extension/src/sw.js:1344-1356` chỉ chạy `assertTypeable(resolved.form)` trên phần tử của ref. `walker.js:85` liệt kê `label` là phần tử tương tác nên label có ref. `sw.js:1416` click vào tâm phần tử, sau đó `input.type` chèn text vào nơi đang có focus. Không có bước nào kiểm tra phần tử đang focus có đúng là phần tử của ref hay không, và cũng không chạy lại bộ lọc nhạy cảm trên nó. Nhánh `replace` (`selectAllInFocus`) cũng chỉ kiểm tra phần tử có sửa được không.
- Chứng minh: `probe-label.mjs` cho kết quả `labelVerdict: {ok:true}`; sau khi click tại tâm label và chạy `insertText('hunter2')`, `activeElement` là `pw` và `pwLength` là 7.
- Kịch bản lỗi: agent nhận lời "điền mật khẩu giúp tôi", nhận ra ô input bị từ chối nên chuyển sang dùng ref của label "Password". Các mẫu khác cũng dẫn tới cùng kết quả: một ô text giả đổi thành password khi focus, hoặc ô OTP tự chuyển focus sang ô kế tiếp.
- Cách sửa: sau cú click và trước khi gõ hoặc xoá, inject một hàm đọc `document.activeElement` (đi xuyên shadow root và iframe cùng origin), chạy `inspectSensitivity` trên facts của nó, và yêu cầu nó là phần tử của ref hoặc nằm trong phần tử đó. Ngoài ra nên từ chối ref không sửa được (không phải input/textarea/contenteditable/role textbox) với một thông báo bảo agent dùng ref của ô nhập.
- Test đề xuất: thêm vào `sensitive.spec.mjs` một trường hợp `<label for=pw>` với `<input type=password>`, gọi `pageType` bằng ref của label, và kỳ vọng `SENSITIVE_FIELD` cùng `pw.value === ''`.

### I-2 (P0): Enter không có tác dụng nhưng vẫn báo đã submit
- Bằng chứng: `input.js:194-210` gửi `rawKeyDown` và `keyUp` mà không có `text:'\r'`. `sw.js:1447-1449` gọi `input.key(Enter)` rồi trả `submitted: Boolean(submit)`.
- Chứng minh (`probe-keys2.mjs`): với Enter dạng raw, form có một input không submit (0 lần), textarea vẫn là `""`, contenteditable không đổi, button không chạy onclick (0 lần), nhưng link thì có kích hoạt. Khi gửi `keyDown` kèm `text:'\r'` thì form submit (1 lần). Tab và Space vẫn hoạt động bình thường.
- Kịch bản lỗi: một form đăng nhập hoặc tìm kiếm thuần HTML không được gửi, trong khi agent tin là đã gửi rồi tiếp tục bước sau. Các trang SPA tự bắt `keydown` Enter vẫn chạy được, nên lỗi này dễ bị che khuất. Test `sensitive.spec` chỉ kiểm tra trường hợp từ chối xác nhận, không kiểm tra trường hợp đồng ý.
- Cách sửa: với Enter, gửi `type:'keyDown'` kèm `text:'\r'` và `unmodifiedText:'\r'`; với Space, kèm `text:' '`. Với ký tự đơn, nên gửi `keyDown` kèm text (hoặc ghi rõ trong mô tả là không gõ chữ). Sau khi submit, nên báo bằng chứng thật (có document mới hoặc sự kiện `submit`), thay vì chỉ echo lại tham số.
- Test đề xuất: dùng form thuần HTML có `<input>` duy nhất, đặt policy `always`, đồng ý xác nhận, rồi kiểm tra sự kiện `submit` đã chạy và textarea nhận được `\n` khi dùng `page_key Enter`.

### I-3 (P1): page_auth báo thành công khi sai mật khẩu
- Bằng chứng: `auth.js:113-121` resolve với `{state:'rejected'}` ở challenge thứ hai (khối code này còn bị lặp hai lần). `sw.js:1077-1094` (`finishAuth`) chỉ coi `CancelAuth`, `timedOut` và `!answered` là lỗi; `'rejected'` có `answered=1` nên rơi vào nhánh `ok:true`. Request thứ hai bị treo cho tới khi gọi `Fetch.disable`.
- Chứng minh (`probe-auth.mjs`, mỗi lần dùng context mới): ca `wrong` cho `state:"rejected"` và `decision:"OK"`.
- Test e2e (`auth.spec.mjs:78-90`) chạy ngay sau lần đăng nhập đúng nên cache auth của Chrome có thể đã gửi sẵn credential đúng. Regex `/reject|credential/` cũng khớp câu "The page may not need credentials" của nhánh timeout. Vì vậy test có thể đang pass sai lý do (PLAUSIBLE).
- Cách sửa: xử lý `state==='rejected'` thành lỗi "server rejected", và trả `CancelAuth` cho request đang treo. Xoá khối lặp và nhánh `requestPaused && authChallenge` không bao giờ chạy tới (`auth.js:141-155`).
- Test đề xuất: chạy ca sai mật khẩu trong một browser context mới, kiểm tra thông báo khớp đúng `/rejected those credentials/`.

### I-4 (P1): credential gửi sang origin khác
- Bằng chứng: `auth.js:102-128` trả credential cho mọi `Fetch.authRequired` mà không so `authChallenge.origin` (và `source === 'Proxy'`) với origin của `url`.
- Chứng minh: ca `redirectToOtherOrigin` trong `probe-auth.mjs`: điều hướng tới `127.0.0.1/go`, nhận 302 sang `localhost/secret`, và credential được gửi tới `localhost:…/secret`, kết quả `decision:"OK"`.
- Kịch bản lỗi: người dùng đưa mật khẩu staging cho agent; một redirect (hoặc một open redirect) dẫn sang host khác, và host đó nhận Basic auth dạng plaintext.
- Cách sửa: chỉ trả credential khi `new URL(url).origin === authChallenge.origin` và `source !== 'Proxy'`; các trường hợp khác trả `CancelAuth`, rồi báo lỗi có nêu origin đã gặp.
- Test đề xuất: dùng chính kịch bản redirect trong probe, kỳ vọng lỗi và server không nhận được header `authorization`.

### I-5 (P1): bộ lọc nhạy cảm không đọc nhãn
- Bằng chứng: `sensitive.js:84` có đọc `facts.label`, nhưng cả `walker.js:182-210` (`formFacts`) lẫn `walker.js:666-679` (`resolveRef.form`) đều không điền `label`. Chỉ có tên hiển thị trong outline mới dùng `el.labels` và `aria-labelledby` (`walker.js:100-107`).
- Chứng minh: `probe-label.mjs` với `<label for=c2>CVV</label><input id=c2 name=f3>` cho kết quả `{ok:true}`.
- Cách sửa: điền `label` (gộp `el.labels`, `aria-labelledby` và `aria-describedby` nếu muốn) ở cả hai chỗ, tốt nhất qua một hàm facts dùng chung, để hai bản sao không lệch nhau.
- Test đề xuất: thêm vào `sensitive.test.mjs` các ca chỉ có `label` (CVV, Card number, Mã OTP); thêm ca e2e với `<label for>`.

### I-6 (P1): shadow DOM bị coi là bị che
- Bằng chứng: `walker.js:1091` và `1121` gọi `doc.elementFromPoint` trên `ownerDocument`, mà với phần tử trong shadow root thì hàm này trả về host. `reaches()` (`walker.js:1192-1203`) không leo qua ranh giới shadow, vì `parentElement` của phần tử con cấp cao nhất là null. Walker vẫn cấp ref trong open shadow root (`walker.js:444-446`).
- Chứng minh: `probe1.mjs` cho `shadowHitTarget.reaches:false`, `hit.id:"host"`. Vì vậy `page_click` và `page_type` sẽ ném "covered by <div> (#host)".
- Cách sửa: dùng `target.getRootNode()`; nếu đó là ShadowRoot thì gọi `root.elementFromPoint`, hoặc dùng `composedPath` và leo qua `host` khi so sánh.
- Test đề xuất: dùng một button trong open shadow root, kỳ vọng `pageClick` qua ref chạy được `onclick`.

### I-7 (P1): iframe nằm dưới mép màn hình
- Bằng chứng: `walker.js:585-592` chỉ xét "outside" theo viewport của frame chứa phần tử, nên một phần tử nằm trọn trong iframe mà iframe ở dưới mép màn hình thì không được cuộn tới. Thêm vào đó, `frameOffset` được tính trước khi cuộn (`walker.js:562`) và không tính lại sau đó.
- Chứng minh: `probe1.mjs` cho `iframeResolve: scrolled:false, inViewport:false, center.y:1548` với viewport cao 600. `pageClick` (`sw.js:1238-1244`) sẽ báo "still outside the viewport after scrolling", dù thực tế chưa cuộn lần nào.
- Cách sửa: kiểm tra cả rect đã quy về top frame so với viewport của top; nếu nằm ngoài thì `scrollIntoView` từng frameElement; sau khi cuộn thì tính lại `offsetToTop`.
- Test đề xuất: thêm vào `iframe.spec.mjs` một iframe cùng origin đặt sau một spacer cao 1500px, kỳ vọng click thành công.

### I-8 (P1): bridge cắt job sau 30 s
- Bằng chứng: `daemon/bridge.mjs:260-271` đặt timer ngay lúc enqueue và không quan tâm `deliveredAt`, với thông báo "No extension polled the job". Trong khi đó schema cho phép `page_download.timeoutMs` tới 120000, `page_auth` tới 60000, `page_wait_for` tới 30000 (chưa tính overhead); `requestConfirm` chờ 30 s; `page_drag` cho phép 2000 điểm × 1000 ms.
- Kịch bản lỗi: người dùng mất 28 s mới bấm "Allow"; daemon trả TIMEOUT; extension vẫn click "Send"; agent retry và tin nhắn được gửi hai lần. Một file tải mất 40 s thì luôn bị báo thất bại.
- Cách sửa: khi job đã được giao, gia hạn deadline theo `timeoutMs` của tool cộng một khoảng biên (hoặc lấy mức trần cho từng tool). Đổi thông báo thành "job ran longer than N ms; it may still complete". Giới hạn `points × stepDelayMs` của drag.
- Test đề xuất: unit test cho bridge với một job đã được giao và chạy quá `jobTimeoutMs`, kiểm tra mã lỗi và thông báo; một test e2e cho download chậm 35 s.

### I-9 (P1): mouse_down, mouse_move, mouse_up không phối hợp được
- Bằng chứng: `sw.js:2621` (`RELEASE_TOOLS`) không có `page_mouse_move`, trong khi `sw.js:2656-2659` nhả nút đang giữ trước mọi action tool không nằm trong danh sách đó. `input.js:264-277` gửi `buttons:0`. Bên trong `page_batch` thì các tool không đi qua `leasedTool`, nên chuỗi này lại chạy được, tức là hành vi không nhất quán.
- Chứng minh: `probe1.mjs` cho `heldMoveEvents` là `pointerdown:1`, `pointermove:0`, `pointermove:0`, `pointerup:0`: trang thấy nút đã được nhả.
- Cách sửa: thêm `page_mouse_move` vào `RELEASE_TOOLS`. Khi `heldPress` có giá trị, `mouseMove` phải gửi `buttons:1` và cập nhật `heldPress.x/y`, đồng thời overlay chuyển sang `holding:true`.
- Test đề xuất: kéo một slider tuỳ biến dùng pointer events bằng chuỗi down, move, up qua ba lời gọi riêng.

### I-10 (P1): page_mouse_move không nội suy
- Bằng chứng: `input.js:270` tính `const t = i / count;` nhưng không dùng; mọi bước đều gửi `(x, y)` đích. Mô tả tool (`mcp-tools.mjs:467-469`) nói "Several interpolated moves, not a single jump". Test `pointer.spec.mjs:105-118` chỉ đếm số lần di chuyển trên phần tử đích nên không phát hiện được.
- Kịch bản lỗi: menu cần `mouseenter` ở các mục trung gian, cử chỉ hover-intent, canvas vẽ theo đường đi: tất cả nhận một cú nhảy.
- Cách sửa: lưu vị trí con trỏ cuối cùng cho từng tab (từ click, move, drag) rồi nội suy từ điểm đó, áp dụng easing.
- Test đề xuất: ghi lại toạ độ các `pointermove`, kỳ vọng tăng đơn điệu từ điểm đầu tới điểm đích.

### I-11 (P1): page_type không dừng khi mất quyền
- Bằng chứng: `input.js:146-155` (vòng perKey) và `input.js:175-191` (`clearField`, tối đa 500 lần) chỉ kiểm tra Pause một lần, tại `lease.guard`, và không bao giờ kiểm tra `lease.isHeld()`. So sánh với `drag` (`input.js:103`).
- Kịch bản lỗi: agent gõ 300 ký tự perKey; người dùng click sang một ô chat khác; phần chữ còn lại đi vào ô của người dùng. Tương tự, `replace` có thể xoá tới 500 ký tự trong ô người dùng vừa focus.
- Cách sửa: kiểm tra `lease.isHeld()` và `!paused` sau mỗi ký tự hoặc mỗi Backspace; nếu không còn quyền thì dừng, báo `LEASE_LOST` kèm `inserted: n`.
- Test đề xuất: mô phỏng thao tác của người dùng giữa lúc gõ perKey 200 ký tự, kỳ vọng việc gõ dừng lại và có mã `LEASE_LOST`.

### I-12 (P1): page_type click sai chỗ và không có bằng chứng
- Bằng chứng: `sw.js:1363` gọi `hitTarget`, hàm này có thể chọn một điểm khác và còn tự `scrollIntoView` (`walker.js:1138-1145`). Nhưng `sw.js:1404-1416` vẫn click tại `resolved.center` đã cũ. `pageClick` thì có dùng `hitCheck.x/y` (`sw.js:1255-1257`). Kết quả trả về chỉ là `{inserted}`, không đọc lại giá trị.
- Kịch bản lỗi: ô nhập nằm dưới sticky header; hitTarget cuộn ô ra giữa màn hình; cú click rơi vào chỗ cũ, focus ở một ô khác, text vào nhầm ô, và kết quả vẫn ghi `target` là ô đúng.
- Cách sửa: dùng điểm của hitTarget, sau đó kiểm tra focus (như ở I-1) và đọc lại `value`/`textContent` để trả `valueMatches` (không trả nội dung với trường nhạy cảm).
- Test đề xuất: ô input nằm sát dưới một header `position:sticky`, kỳ vọng giá trị nằm đúng trong ô đó.

### I-13 (P1): clipboard chạy trong main world
- Bằng chứng: `clipboard.js:20-27` và `60-67` gọi `Runtime.evaluate` không kèm `contextId`, tức là chạy trong main world của trang.
- Kịch bản lỗi: trang ghi đè `navigator.clipboard.readText` hoặc `Promise.prototype.then`. Khi agent đọc clipboard, trang nhận được nội dung người dùng vừa copy, có thể là mật khẩu từ trình quản lý mật khẩu. Khi agent ghi, trang có thể sửa nội dung trước khi nó vào clipboard. Ngoài ra `userGesture:true` cấp user activation cho trang.
- Cách sửa: dùng `Page.createIsolatedWorld` cộng `contextId`, hoặc tốt hơn là offscreen document của extension (reason `CLIPBOARD`), để trang không bao giờ thấy dữ liệu.
- Test đề xuất: trang hook `navigator.clipboard.readText` và `Promise.prototype.then`, kỳ vọng hook không ghi nhận được gì sau `page_clipboard read`.

### I-14 (P1): mô tả hứa xác nhận, mặc định là không hỏi
- Bằng chứng: `policy.js:28-31` đặt `submitConfirm:'never'`, `originAutoAllow:true`, và đây là quyết định của chủ dự án. Trong khi đó `mcp-tools.mjs:191-193` (page_click), `214-216` (page_type), `404-407` (page_dialog), `525-527` (page_batch) và `docs/security-model.md:34,38,127,169` đều nói "always asks".
- Kịch bản lỗi: agent coi bước xác nhận là lưới an toàn ("cứ click Pay, người dùng sẽ được hỏi"), trong khi thực tế không ai được hỏi.
- Cách sửa: giữ nguyên mặc định (vì là quyết định của người dùng), nhưng sửa mô tả thành "asks when the person's policy requires it; default policy runs without asking". Trả `confirmed: 'skipped-by-policy'` trong kết quả, và cập nhật tài liệu.
- Test đề xuất: unit test so mô tả với `DEFAULTS`, ví dụ khẳng định mô tả không chứa "always asks".

### I-15 (P2): đường vòng qua xác nhận khi policy bật (`session`/`always`)
- Bằng chứng: (a) Khi click theo toạ độ thì `resolved` là null nên `isSubmitTarget` trả false (`sw.js:1211-1219`, `1280`). (b) `page_download` (`sw.js:791-800`) và `page_upload` với ref (`sw.js:522`) click mà không kiểm tra submit, không hitTarget, không `inViewport`. (c) Args của từng bước trong `page_batch` không được validate (`mcp-tools.mjs:555`), nên `{confirm:false}` tắt được xác nhận và `{tabId:X}` ghi đè tab (`sw.js:2219`, spread nằm sau). (d) Batch hỏi `batch-submit`, sau đó `pageClick` và `pageType` lại hỏi `submit-click` hoặc `type-submit` ngay giữa batch.
- Cách sửa: chạy hitTest tại toạ độ rồi phân loại bằng chính hàm `isSubmitTarget`. Cho download/upload dùng chung đường click có kiểm tra. Validate args của từng bước bằng `validateArgs(step.tool, args)` và bỏ `confirm`/`tabId`. Truyền một cờ nội bộ cho biết batch đã được duyệt.
- Test đề xuất: bật policy `always`, rồi click toạ độ lên `<button>Pay</button>`; chạy batch có `confirm:false`; kỳ vọng mỗi trường hợp có một xác nhận.

### I-16 (P2): page_navigate
- Bằng chứng: `sw.js:1754-1773`. Grant chỉ được kiểm tra cho `url` đích; back/forward/reload không kiểm tra gì. Không kiểm tra origin hay quyền sở hữu của tab hiện tại (`tabs.js:61-62` nhận bất kỳ `tabId` nào). Không gọi `holdLease`. Lệnh trả về ngay sau `tabs.update`, với `url` lấy theo tham số. Extension ném `BAD_ARGS`, trong khi mô tả hứa `PRIVILEGED_PAGE` (daemon có kiểm tra trước, nhưng hai nơi vẫn lệch nhau).
- Cách sửa: kiểm tra grant cho cả origin hiện tại và origin đích (đích của back/forward thì kiểm tra sau khi commit). Trả về `documentId` cũ để dùng với `page_wait_for`. Dùng mã `PRIVILEGED_PAGE` ở cả hai nơi.
- Test đề xuất: dùng `page_navigate back` để quay về một origin chưa được grant, kỳ vọng bị từ chối hoặc được báo rõ.

### I-17 (P2): click lặp lại khi viewport đổi
- Bằng chứng: `sw.js:1319-1330` click lại mỗi khi `innerWidth/innerHeight` đổi, không xét chính cú click đầu có trúng đích hay không.
- Kịch bản lỗi: nút fullscreen của video (bật rồi tắt ngay), nút mở hoặc đóng sidebar, đổi hướng màn hình.
- Cách sửa: chỉ retry khi hitTest tại điểm cũ cho thấy đích đã dịch chuyển, hoặc khi trước lúc dispatch đã thấy viewport thay đổi; nếu không thì báo `viewportChanged:true`.
- Test đề xuất: button gọi `requestFullscreen`, đếm số lần chạy `onclick`.

### I-18 (P2): xác minh cuộn
- Bằng chứng: `walker.js:744-747` và `762-765` dùng `document.querySelectorAll('*')`, nên không đi vào shadow DOM hay iframe. Bộ lọc dùng `scrollHeight > clientHeight` mà không xét `overflow`, rồi `.slice(0, 60)`, nên các phần tử `overflow:hidden` hoặc `text-overflow:ellipsis` chiếm hết 60 chỗ. Nhánh dự phòng `window.scrollBy` (`walker.js:830-833`) vì thế cuộn thêm một lần. Ngoài ra chỉ chờ một rAF, trong khi smooth scroll có thể chưa kịp chạy.
- Cách sửa: chỉ lấy phần tử có `overflow` là auto/scroll; ưu tiên chuỗi tổ tiên của phần tử dưới điểm cuộn (xuyên shadow root); chờ `scrollend` hoặc 2-3 frame trước khi kết luận.
- Test đề xuất: dùng scroller trong shadow root và một trang có 100 dòng ellipsis, kỳ vọng `via:'wheel'` và không có cú cuộn thứ hai.

### I-19 (P2): page_drag với HTML5 DnD
- Bằng chứng: `input.js:76-130` chỉ gửi mouse event. `probe1.mjs` cho `html5Dnd: []` (không có `dragstart`) ở chế độ headless; ở chế độ có giao diện có thể khác (PLAUSIBLE). Kết quả trả `ok:true`.
- Cách sửa: dùng `Input.setInterceptDrags` cộng `Input.dispatchDragEvent` khi bắt được `Input.dragIntercepted` (giống Playwright), và báo `html5Drag:true/false`.
- Test đề xuất: danh sách sắp xếp được dùng `draggable=true`, kỳ vọng thứ tự thay đổi.

### I-20 (P2): page_key và page_hold_key
- Bằng chứng: `input.js:17-28` thiếu Home, End, PageUp, PageDown, F1-F12 và Insert, nên agent nhận lỗi "unknown key". `input.js:195` sinh `code:'Key1'` và `'Key/'`, và VK cho ',' là 44. Ký tự đơn không kèm `text` nên không gõ được chữ. Trên macOS, phím tắt Cmd cần `commands` (PLAUSIBLE). Schema nhận chuỗi bất kỳ.
- Cách sửa: dùng bảng phím đầy đủ (như `USKeyboardLayout` của Playwright), map `commands` cho phím tắt trên macOS, và thêm `enum` hoặc mô tả rõ những phím được hỗ trợ.

### I-21 (P2): các tool không giữ lease
- Bằng chứng: chỉ những dòng `sw.js` có `holdLease(` mới gọi nó. `pageUpload`, `pageDropFiles`, `pageDownload` (có click), `pageMouseUp`, `pageMouseMove`, `pageClipboard` và `pageNavigate` đều không gọi. Click của upload/download cũng không nằm trong `withAction`.
- Cách sửa: gọi `holdLease` và `withAction` cho mọi tool phát input. Riêng `mouse_up` có thể được miễn khi đang nhả một nút do agent tự giữ.

### I-22 (P2): page_dialog arm mọi loại dialog
- Bằng chứng: `dialog.js:160-167` áp intent cho dialog kế tiếp bất kể `kind`, kể cả `beforeunload` ("Rời trang? Thay đổi chưa lưu").
- Cách sửa: thêm tham số `kind` (mặc định `confirm`), chỉ trả lời khi khớp loại; `beforeunload` cần một intent riêng.

### I-23 (P2): page_select
- Bằng chứng: `sw.js:1566-1660` không gọi `assertTypeable`, nên `<select autocomplete="cc-exp-month">` vẫn được chọn. Nhánh `values` cộng dồn vào lựa chọn sẵn có, và nếu giá trị thứ hai không tồn tại thì giá trị thứ nhất đã được chọn và đã bắn sự kiện. Không kiểm tra `el.disabled`.
- Cách sửa: kiểm tra nhạy cảm; validate toàn bộ `values` trước rồi mới set; thêm tuỳ chọn `replace` (mặc định true) để xoá lựa chọn cũ; từ chối select đang disabled.

### I-24 (P2): danh sách chặn upload
- Bằng chứng: `files.js:22-41` thiếu `~/Library/Application Support/Google/Chrome/` (Cookies, Login Data), `~/.config/google-chrome/`, `.npmrc`, `.pypirc`, `.config/gh/`, các file `*.pem/*.key/*.p12`, `.envrc`, `.password-store`. Không resolve symlink, nên `/tmp/x` trỏ vào `~/.ssh/id_rsa` vẫn lọt qua.
- Cách sửa: để daemon (có quyền đọc filesystem) `realpath` rồi kiểm tra; mở rộng danh sách chặn; cân nhắc chuyển sang allowlist thư mục (ví dụ `~/Downloads`, `~/Desktop` và các thư mục do người dùng chỉ định).

### I-25 (P2): hash audit làm lộ bí mật
- Bằng chứng: `daemon/audit.mjs:48-49` và `71` tính `sha256(canonical args)` rồi lấy 16 ký tự hex, không có salt. Args có `text` của page_type và `password` của page_auth.
- Cách sửa: dùng HMAC với khoá riêng cho mỗi lần cài, hoặc loại `text`, `password` và `promptText` khỏi đầu vào của hash.

### I-26 (P2): phê duyệt không bao giờ bị quên
- Bằng chứng: `policy.js:70` định nghĩa `forgetApprovals`, nhưng không có nơi nào gọi (đã grep toàn bộ `extension/src`). Comment ghi là quên khi điều hướng.
- Cách sửa: gọi hàm này trong `webNavigation.onCommitted` (khi đổi origin) và khi đổi target.

### I-27 (P2): page_batch làm mất bằng chứng
- Bằng chứng: `sw.js:2219-2220` chỉ đẩy `{index, ok:true}`. Deadline chỉ được kiểm tra giữa các bước (`sw.js:2207`), nên một bước `page_drag` có thể chạy rất lâu.
- Cách sửa: trả `result` của từng bước (đã cắt gọn), và truyền deadline xuống cho từng tool.

### I-28 (P2): page_drop_files
- Bằng chứng: `sw.js:714-727` gắn listener ở `document` của top frame, trong main world, qua `window.__casDrop`, nên trang ghi đè được giá trị `seen`. Drop vào iframe cùng origin không được nhìn thấy, và sẽ bị báo "Nothing on the page accepts a file drop".
- Cách sửa: dùng isolated world, gắn listener cho các frame cùng origin, và lấy `target` theo `composedPath`.

## Đề xuất nâng cấp (xếp theo giá trị)

1. Kiểm tra sau hành động cho mọi tool input: phần tử nhận focus hoặc click có đúng là phần tử mục tiêu không, giá trị cuối cùng là gì, có document mới không. Đây là cách xử lý tận gốc I-1, I-2 và I-12, và hợp với triết lý "truthful" của dự án.
2. Một hàm `facts(el)` duy nhất dùng chung cho snapshot, resolve và activeElement, gồm `label`, `aria-labelledby`, shadow host và frame. Sửa được I-5, I-1 và tránh hai bản sao bị lệch nhau.
3. Lớp hình học thống nhất cho shadow DOM và iframe: `getRootNode().elementFromPoint`, cuộn theo chuỗi frame, tính lại offset. Sửa I-6, I-7, và mở đường cho iframe khác origin qua `Target.setAutoAttach` với flatten.
4. Bảng phím đầy đủ cùng `text` và `commands` theo nền tảng. Sửa I-2 và I-20, và mở ra khả năng gõ phím tắt thật.
5. Thời hạn job tuỳ theo tool và cho biết job đã được giao chưa; trả `jobId` để agent hỏi lại trạng thái thay vì retry. Sửa I-8 và loại bỏ hành động lặp.
6. Theo dõi vị trí con trỏ và trạng thái nút theo từng tab, dùng cho cả `mouse_move`, `drag` và `click`, tức là nội suy thật và `buttons` đúng. Sửa I-9 và I-10.
7. Kiểm tra lease và Pause theo từng ký tự hoặc từng bước trong mọi vòng lặp dài. Sửa I-11 và I-21.
8. HTML5 DnD qua `Input.setInterceptDrags`. Sửa I-19.
9. Validate args của từng bước trong batch ở daemon (dùng lại `validateArgs`) và trả kết quả của từng bước. Sửa I-15c và I-27.
10. Đưa clipboard, cờ drop và tìm upload sang isolated world hoặc offscreen document. Sửa I-13 và I-28.
11. Test còn thiếu: đồng ý xác nhận rồi kiểm tra form thật sự được submit; sai mật khẩu trong context mới; ref là label; shadow button; iframe dưới mép màn hình; hover theo đường đi; người dùng thao tác giữa lúc gõ perKey.

## Câu hỏi còn mở

- Có muốn `page_type` từ chối hẳn những ref không sửa được (label, wrapper), hay chỉ chuyển sang kiểm tra phần tử đang focus? Cách đầu đơn giản hơn nhưng làm hỏng các trang dùng wrapper `role=textbox`.
- Mặc định `submitConfirm:'never'` là quyết định của chủ dự án. Báo cáo chỉ đề xuất sửa mô tả và tài liệu. Chủ dự án có muốn đổi mặc định cho riêng `page_dialog arm accept` và `page_auth` không?
- Tôi chưa kiểm chứng I-19 và phần Cmd-shortcut của I-20 ở chế độ Chrome có giao diện; cần chạy một gate có giao diện để chốt.
