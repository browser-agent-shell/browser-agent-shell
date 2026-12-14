---
phase: 01
name: page-text-walker
title: page_get_text đọc DOM thật, có offset và scope
depends_on: []
files_owned:
  - extension/src/find.js
  - extension/src/sw.js
  - shared/mcp-tools.mjs
  - tests/e2e/read-tools.spec.mjs
  - tests/unit/tools-schema.test.mjs
  - README.md
gate: G-ReadText, G-Truthful 3, npm test
---

# Phase 01 — Hàm duyệt DOM cho `page_get_text`

## Bối cảnh

- `pageText()` ở `extension/src/find.js:178` được inject bằng `chrome.scripting.executeScript`,
  nên **phải tự chứa**: không gọi helper ở module scope (comment đầu hàm đã ghi lỗi từng gặp).
- `pageGetText()` ở `extension/src/sw.js:1800` gọi `refs.inject(id, readPageText, [{ maxChars }])`
  và chỉ inject vào frame 0. Iframe cùng origin vẫn truy cập được qua `contentDocument` từ frame 0.
- Daemon bọc kết quả bằng `wrapTextResult` (`daemon/mcp/server.mjs:184`); không cần đổi.
- `extension/src/walker.js` đã có cách đếm `crossOriginFrames` và shadow root; lấy cùng tên trường
  để agent đọc hai tool thấy nhất quán.

## Yêu cầu

### R1 — Duyệt DOM thật, không dùng bản sao

Viết lại phần lấy chữ trong `pageText()` thành một hàm duyệt cây trên phần tử thật:

- **Text node:** lấy `nodeValue`, gộp khoảng trắng như CSS `white-space: normal`. Giữ nguyên với
  `pre`, `pre-wrap` (theo computed style của phần tử cha).
- **Chữ bị ẩn:** bỏ cả cây con khi `display: none` (`checkVisibility()` trả false vì display).
  Với `visibility: hidden`, chỉ bỏ text node có phần tử cha đang bị ẩn, vì phần tử con có thể đặt
  lại `visibility: visible`. Không lọc theo opacity hay khung nhìn: chữ nằm ngoài màn hình vẫn là
  nội dung.
- **Xuống dòng:** `br` thêm `\n`. Phần tử có display dạng khối (`block`, `list-item`, `flex`,
  `grid`, `table`, `table-row`…) thêm `\n` trước và sau. `p` và `h1`–`h6` thêm `\n\n`.
  `table-cell` thêm `\t` giữa các ô. Cuối cùng gộp từ 3 dòng trống trở lên thành 2 như hiện nay.
- **Bỏ qua:** `script`, `style`, `noscript`, `template`, `svg`, `canvas`.
- **Trường nhập:** `input`, `textarea`, `select` và phần tử có `isContentEditable` trên gốc vùng
  editable thì không duyệt vào trong, chỉ thêm `[aria-label hoặc placeholder hoặc label]`. Nếu
  không có label thì không thêm gì. Đây là ranh giới bảo mật; giữ comment giải thích.
- **Shadow DOM:** gặp `el.shadowRoot` (open) thì duyệt shadow root thay cho light DOM. Phần tử
  `slot` duyệt `assignedNodes({ flatten: true })`. Đếm `closedShadowRoots` theo cách `walker.js`
  đang làm, nếu không phát hiện được thì không đoán.
- **Iframe:** thử `frame.contentDocument`. Đọc được thì duyệt `body` của nó. Bị chặn hoặc
  `null` thì tăng `crossOriginFrames`.
- **Ngân sách thời gian:** dừng sau `budgetMs` (mặc định 2500 như snapshot) và báo
  `truncatedReason: "time"`.

### R2 — `scope`

Tham số mới `scope: "main" | "body"`, mặc định `"main"`.

- `"main"`: giữ nguyên `contentRoot()` hiện có để chọn vùng. `G-Truthful 3` phải xanh.
- `"body"`: duyệt từ `document.body`.
- Kết quả vẫn trả `region` như hiện nay.

### R3 — `offset` để đọc tiếp

Tham số mới `offset` (số nguyên ≥ 0, mặc định 0).

- Dựng toàn văn rồi trả `text = full.slice(offset, offset + maxChars)`.
- Trả thêm `offset`, `nextOffset` (`null` khi đã hết) và `totalChars`.
- `truncated` nghĩa là "còn chữ sau đoạn này", tức `nextOffset !== null`.
- Kết quả có `documentId` (lấy như `refs.snapshot` làm). Mô tả tool ghi rõ: nếu `documentId` đổi
  giữa hai lần gọi thì trang đã điều hướng, phải đọc lại từ `offset: 0`.
- Giữ `maxChars` tối đa 200.000. `offset` lớn hơn `totalChars` thì trả chuỗi rỗng và
  `nextOffset: null`, không ném lỗi.

### R4 — Báo những gì không đọc được

Thêm `skipped: { crossOriginFrames, closedShadowRoots }` vào kết quả. Giống `walker.js`, mục đích
là để agent biết mình đang thiếu gì chứ không tưởng là đã đủ.

### R5 — Hợp đồng tool

- `shared/mcp-tools.mjs`: thêm `offset`, `scope` (và `budgetMs` nếu cần) vào `inputSchema`, sửa
  mô tả cho nói rõ cách đọc tiếp bằng `nextOffset` và ý nghĩa của `skipped`.
- `extension/src/sw.js` `pageGetText`: chuyển các tham số mới vào `inject`, ghi thêm `offset` và
  `scope` vào log.
- `tests/unit/tools-schema.test.mjs`: cập nhật nếu test kiểm schema chi tiết.
- `README.md:190`: sửa một dòng mô tả `page_get_text`.

## Test (`tests/e2e/read-tools.spec.mjs`)

Thêm fixture dựa trên `probe-clone-text.mjs` và `probe-live-innertext.mjs` trong thư mục plan,
và các gate sau:

1. **G-ReadText-Visible:** không có `HIDDEN-DISPLAY-NONE`, `HIDDEN-ATTR`, `HIDDEN-VISIBILITY`.
   Có một phần tử con `visibility: visible` trong cha bị ẩn, và chữ của nó phải có.
2. **G-ReadText-Layout:** có `line A\nline B`, `item 1\nitem 2`, và `Title` đứng ở dòng riêng.
3. **G-ReadText-Reach:** có `SHADOW-MARKER` (open shadow root, kèm một slot) và `IFRAME-MARKER`
   (srcdoc cùng origin). Một iframe khác origin làm `skipped.crossOriginFrames === 1`.
4. **G-ReadText-NoValues:** giá trị `input`, chữ vừa gõ vào `textarea`, chữ trong
   `contenteditable` và chữ option của `select` đều không có. Mở rộng test hiện có, không thay thế.
5. **G-ReadText-Paging:** với `maxChars: 100`, gọi lặp theo `nextOffset` rồi ghép lại phải bằng
   kết quả một lần gọi với `maxChars` lớn. Lần cuối `nextOffset === null`.
6. **G-ReadText-Scope:** `scope: "body"` có nav, aside, footer; mặc định thì không.

## Các bước

1. Viết các gate 1–6 trước và chạy để thấy chúng đỏ trên code hiện tại.
2. Viết lại `pageText()` theo R1–R4, vẫn tự chứa trong một hàm.
3. Nối tham số qua `sw.js` và schema (R5).
4. Chạy `npm run test:read-tools`, `npm run test:truthful`, `npm test`, rồi
   `npm run test:gates`.
5. Đo trên một trang thật lớn (ví dụ một bài Wikipedia dài) để xác nhận chạy xong trong ngân sách
   thời gian và `nextOffset` đi hết được trang.

## Rủi ro

- **Hiệu năng:** `getComputedStyle` cho mọi phần tử tốn hơn `innerText`. Chỉ gọi cho phần tử, không
  gọi cho text node, và có ngân sách thời gian. Nếu trang thật vượt ngân sách thì cache style theo
  phần tử trong một lần gọi.
- **Thay đổi kết quả:** agent đang dựa vào output cũ sẽ thấy chữ khác đi (ít chữ ẩn hơn, nhiều
  xuống dòng hơn). Đó là sửa lỗi, không phải phá hợp đồng; các trường cũ vẫn giữ nguyên.

## Rollback

Thay đổi nằm gọn trong `pageText()`, `pageGetText()` và schema. Revert một commit là về hành vi
cũ; không có migration hay dữ liệu lưu trữ.
