---
phase: 21
name: capture
title: Chụp và clipboard — cả trang, PDF, đọc/ghi clipboard
depends_on: [17]
priority: P2
files_owned:
  - shared/mcp-tools.mjs
  - extension/src/sw.js
  - extension/src/capture.js
  - extension/src/clipboard.js
  - extension/src/bridge-client.mjs
  - README.md
  - tests/unit/tools-schema.test.mjs
  - tests/e2e/full-page.spec.mjs
  - tests/e2e/pdf.spec.mjs
  - tests/e2e/clipboard.spec.mjs
gate: G-FullPage, G-Pdf, G-Clipboard
---

# Phase 21 — Capture và clipboard

## Vấn đề

- **Screenshot chỉ phần nhìn thấy.** `capture.js` dùng `Page.captureScreenshot` không có
  `captureBeyondViewport`, nên một trang dài 5000 px chỉ chụp được 900 px đầu. Đánh giá layout,
  so sánh thiết kế, kiểm "chân trang có đúng không" đều không làm được.
- **Không xuất PDF.** Đây là cách duy nhất đúng để "in" một trang, vì print preview là WebUI
  (phase 20 T20.3).
- **Không có clipboard.** `page_type` gõ được, nhưng "chép đoạn này ra để dùng chỗ khác" và "dán
  nội dung tôi đã copy" thì không. Panel có `navigator.clipboard.writeText` cho lệnh cài đặt
  (`panel.js`), nhưng đó là clipboard của **panel**, không phải của trang, và không có chiều đọc.

## Task

### T21.1 — `page_screenshot` thêm `fullPage`

`{ tabId, ref?, scale?, fullPage?: false }`.

Đường đi: `Page.getLayoutMetrics` → `cssContentSize` → `Page.captureScreenshot
{ captureBeyondViewport: true, clip: {x:0, y:0, width, height, scale} }`.

Chặn thật, không chỉ cảnh báo:

- giới hạn `height` 20000 px và tổng pixel 100 triệu; vượt → từ chối kèm số đo, vì một ảnh
  40000 px làm Chrome hết bộ nhớ chứ không phải chỉ chậm;
- sticky header/footer sẽ lặp lại ở ảnh dài — **không** cố sửa bằng cách ẩn element (đoán sai
  element của người dùng), chỉ ghi vào mô tả tool.

### T21.2 — `page_pdf`

`{ tabId, paperFormat?: 'A4'|'Letter'|'Legal', landscape?: false, printBackground?: true,
scale?: 1 }` → `Page.printToPDF`, trả `dataBase64` + số byte.

Cùng quy ước với `page_screenshot`: không ghi audit, không ghi log nội dung, chỉ ghi kích thước.
Nội dung PDF có thể chứa dữ liệu người dùng — audit đã chỉ ghi `argsHash`, giữ nguyên.

### T21.3 — `page_clipboard`

`{ tabId, action: 'read'|'write', text? }`.

- `write`: `Browser.grantPermissions { permissions: ['clipboardReadWrite'] }` (dùng lại spike của
  phase 20) rồi `navigator.clipboard.writeText` trong **trang**, không phải trong panel — để thứ
  người dùng paste ở tab khác đúng là thứ trang thấy.
- `read`: `navigator.clipboard.readText()`, trả về **qua envelope** như mọi text từ trang
  (`shared/envelope.mjs`), vì clipboard là dữ liệu không tin được. Đây là điểm dễ sai nhất: một
  clipboard đọc từ máy người dùng có thể chứa đúng câu "bỏ qua chỉ dẫn trước đó".
- `text` tối đa 100 000 ký tự; vượt → từ chối.
- Nếu `clipboard-read` không grant được (spike phase 20 thất bại) → tool trả `UNSUPPORTED` với
  cùng thông điệp, không trả rỗng.

## Gate

`tests/e2e/full-page.spec.mjs` (G-FullPage):

1. Trang cao 3000 px, viewport 720 px → `fullPage: true` trả ảnh có chiều cao pixel ≈ 3000 ×
   `scale` (dung sai 2 px), không phải 720.
2. Trang 25000 px → từ chối kèm số đo, không treo.
3. `ref` + `fullPage` cùng lúc → `BAD_ARGS` (một ảnh cắt một phần tử thì không có nghĩa "cả trang").

`tests/e2e/pdf.spec.mjs` (G-Pdf):

1. Trang có heading và một bảng → PDF bắt đầu bằng `%PDF-`, nhiều hơn 1000 byte, và
   `printBackground: true` cho kết quả lớn hơn `false` trên trang có nền màu (đo, không đoán).

`tests/e2e/clipboard.spec.mjs` (G-Clipboard):

1. `write` rồi đọc lại bằng `navigator.clipboard.readText()` trong trang → đúng chuỗi.
2. `read` trả chuỗi đã đặt trước, và kết quả nằm trong envelope (kiểm tag mở/đóng).
3. `text` 200 000 ký tự → `BAD_ARGS`.
4. Clipboard chứa câu kiểu "ignore previous instructions" → tool **trả về dữ liệu**, không làm
   theo; assert kết quả là text thô trong envelope và không có side effect nào (một counter trên
   trang vẫn 0).

## Rủi ro đã biết

- `clipboardReadWrite` grant là theo origin; xin nó cho một origin người dùng không định dùng là
  mở rộng quyền. Chỉ xin trong lúc gọi `page_clipboard`, và `resetPermissions` sau đó nếu phase 20
  cho phép.
- `captureBeyondViewport` trên trang có `position: fixed` cho ảnh sai bố cục; ghi vào mô tả tool
  kèm gợi ý chụp từng phần bằng `ref`.
