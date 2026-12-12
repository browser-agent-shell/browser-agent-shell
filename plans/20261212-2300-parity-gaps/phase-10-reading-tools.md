---
phase: 10
name: reading-tools
title: Đọc trang hiệu quả — find, get_page_text, read_console_messages
depends_on: [09]
blocks: [12]
parallel_with: [11]
files_owned:
  - extension/src/find.js
  - extension/src/console.js
  - shared/mcp-tools.mjs
  - daemon/mcp/server.mjs
  - tests/e2e/find.spec.mjs
  - tests/e2e/read-tools.spec.mjs
gate: G-Find, G-ReadText, G-Console
---

# Phase 10 — Ba tool đọc

Hiện agent chỉ có `page_snapshot`. Trên trang lớn, snapshot trả hàng trăm dòng và agent phải đọc
hết để tìm một nút — tốn token và dễ chọn nhầm. Ba tool dưới đây là những gì agent hỏi nhiều nhất
sau khi đã snapshot.

## Task

### T10.1 — `find`

```js
export function findElements({ query, role, limit = 20, documentId })  // chạy trong page
```

Quy tắc khớp, theo thứ tự ưu tiên (ghi rõ trong docstring vì đây là chỗ dễ thành "đoán"):

1. khớp **chính xác** accessible name (case-insensitive);
2. khớp **đầu chuỗi** của accessible name;
3. khớp **chứa** trong accessible name;
4. khớp trong `placeholder` / `aria-label` / `title` / `value` của submit-button;
5. nếu `role` được truyền, lọc theo role **sau** khi khớp text.

Không dùng substring trên `textContent` của container (sẽ khớp cả trang). Không trả element không
hiển thị trừ khi `includeHidden: true`.

Trả về cùng hình dạng một dòng outline (`ref`, `role`, `name`, `box`) để agent dùng được ngay với
`page_click`, cộng thêm `matchedBy: 'exact'|'prefix'|'contains'|'attribute'`.

Ref phát ra phải **cùng store** với `page_snapshot` để `page_click` nhận — nếu không thì `find` vô
dụng.

### T10.2 — `get_page_text`

```js
export function pageText({ maxChars = 20000 })   // chạy trong page
```

- Trả text đọc được: `innerText` của `body` sau khi bỏ `script/style/noscript/svg`, không trả HTML.
- Tôn trọng `maxChars`, và **nói rõ** khi cắt (`truncated`, `totalChars`).
- Không trả nội dung của field nhập (không lấy `input.value`) — cùng lý do như `accessibleName`
  (xem `docs/security-model.md` §4).
- Bọc trong `wrapUntrusted` ở daemon, y như snapshot.

### T10.3 — `read_console_messages`

```js
export function installConsoleCapture(tabId)   // Runtime.enable + Runtime.consoleAPICalled + exceptionThrown
export function readConsole(tabId, { limit = 50, level })
```

- Giữ vòng đệm 200 message mỗi tab, có `level`, `text`, `at`, `url`, `line`.
- Bắt cả `Runtime.exceptionThrown` (lỗi không do console) — đây mới là thứ agent cần khi trang hỏng.
- Text của console là **text của trang** → bọc envelope khi trả cho agent.
- Xoá vòng đệm khi navigate (documentId đổi).

### T10.4 — Schema

Thêm 3 tool vào `shared/mcp-tools.mjs`, giữ đúng quy ước hiện có:

- `annotations: READ` cho cả ba.
- `additionalProperties: false`.
- `find` có `oneOf` cho `query`/`role`? Không — cả hai đều optional nhưng phải có ít nhất một:
  dùng `anyOf: [{required:['query']}, {required:['role']}]`.

Tổng tool: **16**.

## Verification

```sh
npm run test:find
npm run test:read-tools
```

`find.spec.mjs`:

1. Trang 2400 node / 400 nút. `find("Press me")` trả đúng 1 kết quả, `matchedBy: 'exact'`, và
   `page_click` trên ref đó click đúng nút.
2. `find("press")` (prefix, khác hoa thường) trả cùng nút đó, `matchedBy: 'prefix'`.
3. `find("ress m")` trả `matchedBy: 'contains'`.
4. `find` không trả element ẩn; với `includeHidden: true` thì trả.
5. Ref từ `find` dùng được với `page_click` **ngay**, không cần snapshot lại.
6. Không khớp gì → mảng rỗng, không lỗi.

`read-tools.spec.mjs`:

1. `get_page_text` trả text của trang, không có thẻ HTML, `truncated: false`.
2. Trang dài 200 000 ký tự → `truncated: true`, `text.length <= maxChars`.
3. Không có giá trị field trong text (đặt một `input value="SECRET"` và assert không xuất hiện).
4. `read_console_messages` trả message do trang phát, kèm `level` đúng.
5. `console.error` + một exception chưa bắt → cả hai đều có mặt.
6. Sau navigate, buffer rỗng (không lẫn log của document trước).

## Done criteria

- [ ] 3 tool mới trong `tools/list`, tổng 16
- [ ] `find` phát ref dùng được ngay với `page_click`
- [ ] Text từ console và page text đều nằm trong envelope khi tới agent
- [ ] Không có giá trị field nào trong `get_page_text`
- [ ] `tests/e2e/mcp.spec.mjs` cập nhật số tool và vẫn xanh

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| `find` khớp nửa trang vì container có text | Chỉ so trên accessible name của element lá; không dùng `textContent` của container |
| Ref của `find` khác store của snapshot | Dùng chung `globalThis.__agentShellRefs` và cùng `documentId` |
| Console buffer giữ dữ liệu trang cũ | Khoá theo `documentId`, xoá khi đổi |
| `get_page_text` vô tình lấy text trong `<input type=password>` | `innerText` không trả value của input; vẫn thêm test khẳng định |
