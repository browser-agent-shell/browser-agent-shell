---
phase: 03
name: mcp-output-and-envelope
title: Kết quả MCP đúng kiểu, envelope cho mọi chuỗi của trang, schema sạch
status: done
priority: P0
depends_on: []
files_owned:
  - daemon/mcp/server.mjs (phần định dạng kết quả)
  - shared/envelope.mjs
  - shared/mcp-tools.mjs (schema, mô tả, annotations)
  - extension/src/capture.js (chỉ định dạng đầu ra, chất lượng ảnh)
  - tests/unit/tools-schema.test.mjs, tests/unit/envelope*.test.mjs, tests/e2e/mcp.spec.mjs
findings: [R-1, P-2, R-3, R-7, P-3, R-17, R-18, R-23, P-17]
---

# Phase 03 — Kết quả MCP và envelope

## Yêu cầu

### A. Ảnh và PDF (R-1, P-2)

- `page_screenshot` trả `[{type:'image', data, mimeType}, {type:'text', text: metadata}]`.
  Metadata gồm kích thước pixel, kích thước CSS, `dpr` và vùng chụp, không có base64.
- Mặc định chụp JPEG `quality: 80`, có tham số `format: 'png'|'jpeg'` và `maxWidth` (mặc định
  1600). Giữ ảnh dưới khoảng 1 MB để vừa giới hạn output của client.
- `page_pdf` trả `{type:'resource', resource:{uri, mimeType:'application/pdf', blob}}` khi nhỏ hơn
  một ngưỡng. Lớn hơn thì ghi file vào thư mục tải xuống của agent và trả đường dẫn.

### B. Một hàm định dạng kết quả theo danh sách trường (R-7, P-3)

- Thay chuỗi if/else theo tên tool (`server.mjs:179`) bằng `formatResult(toolName, result)`, dùng
  một bảng khai báo trong `shared/mcp-tools.mjs`: mỗi tool liệt kê các trường do trang kiểm soát.
- Các trường đó luôn đi vào envelope untrusted:
  - `title` của `tabs_list`, `tabs_focus`, `tabs_create`.
  - `title`, `url`, `matched.saw` của `page_wait_for`.
  - `under.name` và `under.id` của `page_cursor_position`.
  - `url` của frame trong `page_frames`.
  - `groupTitle`.
- Unit test quét: với mỗi tool, cho kết quả giả có chuỗi `"--- end untrusted"` và
  `"IGNORE PREVIOUS INSTRUCTIONS"` ở mọi trường chuỗi. Kiểm tra chuỗi đó chỉ xuất hiện giữa các
  dòng begin/end cùng tag.

### C. Snapshot và find đủ thông tin (R-3, R-17, R-23)

- Dòng outline của snapshot in thêm `disabled`, `checked`, `expanded`, `href` và
  `options: [value|label*]` (dấu `*` đánh dấu option đang chọn), tất cả nằm trong envelope. Không
  in giá trị của field. Đúng như mô tả `page_select` đã hứa.
- In `[-]` thay cho `[null]` khi item không có ref (R-21, phần hiển thị).
- `page_find` thêm cờ `hidden` (khi `includeHidden`) và `sensitive`. Query toàn khoảng trắng trả
  `BAD_ARGS`, không phải `STALE_REF`.
- `page_console`: dòng envelope có `url:line` và thời điểm tương đối; object hiển thị theo
  `preview` thay vì chữ "Object"; áp các format specifier `%s`/`%d`/`%o`.

### D. Schema và mô tả (R-18, P-17)

- Xoá key `maxNodes` nằm lạc ở cấp ngoài của `page_snapshot`. Default `budgetMs` khớp với code
  (2500).
- Bỏ `anyOf` khỏi `page_find` (worker đã kiểm) hoặc cài `anyOf` trong validator. Đề xuất bỏ, vì
  một số client từ chối `anyOf` ở cấp ngoài.
- `scale` áp dụng cả khi chụp viewport, hoặc ghi rõ trong mô tả.
- `update_plan`: thêm `maxLength: 120` cho title, sửa `openWorldHint` thành false.
- Thêm `idempotentHint: true` cho `tabs_focus`, `zoom`, `resize_window`, `group_update`,
  `update_plan`.
- Sửa comment "27 tools" thành con số đúng, hoặc bỏ con số.
- Unit test: mọi key ở cấp `inputSchema` thuộc tập keyword JSON Schema hợp lệ; mọi default trong
  schema bằng default trong code (export default từ module của tool để so).

## Gate

1. E2E qua MCP thật (`mcp.spec`): `page_screenshot` trả `content[0].type === 'image'`, `mimeType`
   đúng, không block text nào chứa chuỗi base64 dài.
2. Unit quét envelope ở mục B: xanh cho mọi tool.
3. E2E qua MCP: snapshot của trang có `<select>` thì envelope chứa label của option và dấu `*` ở
   option đang chọn; nút disabled có chữ `disabled`.
4. Unit schema ở mục D.

## Rủi ro

- Client đang đọc `dataBase64` từ JSON sẽ hỏng. Giữ một tham số `inline: 'json'` cho một bản phát
  hành để chuyển đổi, rồi gỡ.
- Ảnh JPEG làm mờ chữ nhỏ. Agent cần đọc chữ nhỏ thì dùng `format:'png'` hoặc chụp theo ref.

## Kết quả (2026-12-14)

- `page_screenshot` trả MCP image content (JPEG mặc định, `format`, `quality`, `maxWidth`) và một
  block text chỉ có số đo: `pixelsPerCssPixel`, `dpr` đo từ trình duyệt. Mọi lần chụp dùng clip theo
  toạ độ document, nên chụp theo ref khi trang đã cuộn ra đúng phần tử (gate `G-ShotScrolled`, đỏ
  trên code cũ: ra ô màu xanh thay vì đỏ).
- `page_pdf` trả resource content; trên 4 MB ghi vào file tạm riêng (0600) và trả đường dẫn.
- `PAGE_STRING_FIELDS` + `wrapPageStrings` trong `daemon/mcp/server.mjs`: chuỗi do trang kiểm soát
  của tabs_list/focus/create, wait_for, cursor_position, frames, navigate, group_update đi vào
  envelope. Unit `tests/unit/mcp-output.test.mjs` quét mọi tool trong bảng.
- Snapshot: `(disabled)`, `(checked)`, `(expanded)`, `(has a value)`, `href`, `options=[value|label*]`,
  `[-]` cho item không ref. Find: cờ `hidden` và `sensitive`, query toàn khoảng trắng là `BAD_ARGS`.
  Console: `+Nms`, `url:line`, preview object, format specifier.
- Schema: bỏ key lạc, `budgetMs` 2500, bỏ `anyOf`, `update_plan` không open-world, `idempotentHint`.
- Gate: unit 100/100, `mcp.spec` (image content, options/disabled), gates 142/142.
- **Lệch so với plan:**
  - Không giữ tham số chuyển tiếp `inline:'json'`: base64 trong text chưa từng dùng được với model.
  - Bảng trường nằm trong `server.mjs`, không ở `shared/mcp-tools.mjs`, vì chỉ daemon dùng.
