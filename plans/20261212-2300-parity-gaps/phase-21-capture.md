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

## Kết quả thi hành (2026-12-13)

`G-FullPage`, `G-Pdf`, `G-Clipboard` xanh. Số đo thật: viewport 717 px → ảnh cả trang 3126 px;
PDF A4 32895 byte, `printBackground: false` 32868 byte; clipboard ghi/đọc lại 22 ký tự.

### Ba điều chỉnh so với plan

1. **Clipboard đọc cần permission mà agent không xin được.** Đo trực tiếp trong trang, tab đã
   focus: `navigator.clipboard.readText()` vẫn ném `NotAllowedError`. Đây đúng là permission mà
   phase 20 đã đo là không cấp được từ session của tab. Nên `page_clipboard read` **giữ lại** nhưng
   khi bị chặn thì trả lỗi nêu tên `NotAllowedError` và việc cần làm (người dùng cho phép một lần).
   Gate kiểm cả hai trạng thái: bị từ chối trước, và round-trip đúng sau khi harness cấp permission.
   Một tool trả `""` sẽ trông y hệt "clipboard rỗng" — đó là kiểu sai tệ nhất.
2. **`page_pdf` từ chối `paperFormat` lạ ngay trong tool**, không chỉ ở schema. Lý do: một caller
   gọi thẳng worker (panel, hoặc tool sau này) sẽ lặng lẽ nhận A4 thay vì biết tên mình sai.
3. **`fullPage` + `ref` bị từ chối**, và gate phải dùng một **control thật** để thử — chỉ phần tử
   tương tác mới có ref, nên một dòng text không dùng được cho ca này.

### Ba bug thật do gate bắt

1. **`clipboard.js` import `../../shared/envelope.mjs`** — nằm ngoài thư mục extension, nên
   service worker **chết ngay khi nạp** ("Target page, context or browser has been closed"). Sửa:
   extension trả text thô, `daemon/mcp/server.mjs` bọc envelope như `page_get_text`. Một chỗ bọc,
   và không có import nào vượt khỏi gốc extension.
2. **Tham số `action` che mất hàm `action()`** của module → `TypeError: action is not a function`.
   Đổi tên tham số thành `mode`.
3. **`printBackground` chỉ khác 27 byte.** Assertion đầu tiên tôi viết so sánh `landscape.bytes`
   với `withBg.bytes` — trùng số, fail. So sánh **nội dung** chứ không so độ dài: hai PDF cùng
   trang có thể cùng số byte mà khác tài liệu.

### Giới hạn đã biết

- Ảnh dài trên trang có `position: fixed` sẽ lặp header/footer. Không tự ẩn element (đoán sai
  element của người dùng), ghi trong mô tả tool.
- Giới hạn 20000 px và 100 triệu pixel được kiểm **trước** khi chụp; gate chứng minh trang 26000 px
  bị từ chối kèm số đo.
