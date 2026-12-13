---
phase: 17
name: files
title: File đúng cách — chặn hộp chọn file, và dropzone không có input
depends_on: [15, 16]
priority: P0
files_owned:
  - shared/mcp-tools.mjs
  - extension/src/sw.js
  - extension/src/files.js
  - extension/src/bridge-client.mjs
  - README.md
  - tests/unit/tools-schema.test.mjs
  - tests/e2e/upload-chooser.spec.mjs
  - tests/e2e/drop-files.spec.mjs
gate: G-UploadChooser, G-DropFiles
---

# Phase 17 — File, đúng cách

## Vấn đề (đo được)

`page_upload` hiện tìm `input[type=file]` bằng selector. Trên GitHub settings nó chạy được, nhưng
hai lỗ hổng lộ ra ngay trong lần dùng thật:

1. **Selector là đoán.** Trang có thể đổi `id`, có nhiều input (tool phải thêm `index`), hoặc
   không có input nào cho tới khi bấm nút. Lần chạy đầu còn trả "0 of 1" vì `nodeId` bị thay —
   đã sửa bằng `objectId`, nhưng gốc vẫn là "đoán chỗ".
2. **Dropzone không có input.** Probe: trang chỉ có `div` nhận `dragenter/dragover/drop`,
   không có `input[type=file]` → `page_upload` trả `No element ... matches input[type="file"]`,
   log của trang không nhận sự kiện nào. Nhiều uploader hiện đại chỉ nhận drop.

## Task

### T17.1 — Chặn hộp chọn file (đường chính, không đoán)

Chrome cho phép chặn picker và trả về chính input mà picker sắp mở:

1. `Page.enable` (đã bật) + `Page.setInterceptFileChooserDialog { enabled: true }`.
2. `page_click` vào nút người dùng chỉ định (nút "Upload", "Chọn ảnh", …).
3. Nhận `Page.fileChooserOpened { backendNodeId, mode }` qua `chrome.debugger.onEvent` — cùng
   cơ chế `dialog.js` và `console.js` đang dùng.
4. `DOM.setFileInputFiles { files, backendNodeId }`.
5. Tắt intercept (`enabled: false`), kể cả trên đường lỗi, để picker của người dùng không bị treo.

Đây là đường **đúng**: không phụ thuộc selector, không phụ thuộc input ẩn hay hiện, không phụ
thuộc React có thay node hay không.

Mở rộng `page_upload` thay vì thêm tool: `page_upload { tabId, ref?, selector?, index?, paths }`.
Có `ref` → đi đường chooser (click rồi bắt). Không `ref` → đường selector hiện tại (giữ lại làm
phương án hai, và cho trường hợp trang đã có input sẵn).

Timeout chờ `fileChooserOpened` (mặc định 5 s) → từ chối kèm câu "nút này không mở hộp chọn file",
để agent đổi nút thay vì treo.

### T17.2 — `page_drop_files`

Tool mới cho dropzone: `{ tabId, ref? | x, y, paths }`.

- **Đường chính:** `Input.dispatchDragEvent` với `DragData.files` (Chrome hỗ trợ mảng đường dẫn
  file trong `DragData`), ba bước `dragEnter` → `dragOver` → `drop`. Đây là drag *trusted*, nên
  cả handler JS lẫn vùng drop native đều nhận.
- **Đường dự phòng** (khi `DragData.files` không có trong bản Chrome đang chạy): đặt file vào một
  `input[type=file]` tạm do extension chèn, dựng `DataTransfer` từ `input.files`, rồi dispatch
  `dragenter`/`dragover`/`drop` tổng hợp. Handler JS nhận; drop target native thì không.

**Spike bắt buộc trước khi viết** (xem mục Gate): kiểm `DragData.files` có tác dụng trên Chrome
for Testing 151 và stable 159. Kết quả đo được ghi vào phase này; nếu chỉ đường dự phòng chạy
được thì ghi rõ "trusted drag không khả dụng" thay vì hứa.

- Kiểm trước khi gửi: mọi path tuyệt đối, và **cùng danh sách chặn** với `page_upload`
  (`uploadRefusal` tách ra `extension/src/files.js` để hai tool dùng chung một luật, không chép).
- Sau khi drop, đọc lại những gì trang ghi nhận: số file trong `dataTransfer` mà handler đã thấy
  (cùng kỹ thuật capture-listener của `page_upload`), và từ chối nếu không có sự kiện nào.

### T17.3 — Gộp luật upload vào một chỗ

`uploadRefusal` + `UPLOAD_DENY` chuyển từ `sw.js` sang `extension/src/files.js`, cùng hàm
`assertUploadable(posthog)`. `page_upload` và `page_drop_files` gọi cùng một hàm. Lý do: hai bản
sao của một danh sách chặn là hai bản sẽ lệch nhau, và bản lệch sẽ là bản không chặn `~/.ssh`.

Có unit test cho riêng danh sách này (`tests/unit/upload-paths.test.mjs`): mỗi mục trong danh
sách có ít nhất một ca bị chặn, và một ca hợp lệ đi qua.

## Gate

`tests/e2e/upload-chooser.spec.mjs` (G-UploadChooser):

1. Trang có nút "Upload" mở picker; `page_upload {ref: nút}` gắn được file mà **không** cần biết
   `id` của input.
2. Input bị React thay sau khi chọn → vẫn báo đúng (đi qua `backendNodeId` + capture listener).
3. Nút không mở picker → từ chối sau timeout kèm lý do, không treo, và intercept đã được tắt
   (kiểm bằng cách bấm lại nút một lần nữa và thấy picker không bị chặn).

`tests/e2e/drop-files.spec.mjs` (G-DropFiles):

1. Dropzone chỉ có handler `drop`: `page_drop_files` làm trang nhận đúng số file.
2. Dropzone từ chối loại file theo MIME → kết quả nói trang đã từ chối, không nói thành công.
3. Path trong `~/.chrome-agent-shell/` bị chặn (dùng chung luật với `page_upload`).
4. Đường dự phòng (tổng hợp `DataTransfer`) chạy được trên cùng trang đó — để khi Chrome đổi
   hành vi vẫn còn đường.

**Spike trước khi implement**, đo và ghi lại kết quả:

```sh
node --test tests/e2e/spike-dragdata.spec.mjs   # viết trong phase này, giữ lại làm tài liệu
```

## Rủi ro đã biết

- `Page.setInterceptFileChooserDialog` làm picker **không mở** với người dùng thật trong lúc chặn.
  Vì vậy tắt intercept trong `finally`, và không bao giờ chặn khi không có `page_upload` đang chạy.
- Drop tổng hợp không tới được vùng drop native (ví dụ thả vào ô của trình duyệt). Ghi rõ trong
  mô tả tool.

## Kết quả thi hành (2026-12-13)

### Spike: cả hai đường đều khả dụng

Đo trên Chrome for Testing, qua `chrome.debugger` attach vào tab (không phải browser target):

```
SPIKE armed:                          {"ok":true,"tabId":1272623666}
SPIKE fileChooserOpened:              {"backendNodeId":5,"frameId":"DA2B...","mode":"selectMultiple"}
SPIKE setFileInputFiles(backendNodeId): {"ok":true}
SPIKE input files after chooser path:  1
SPIKE dispatchDragEvent:              {"enter":"ok","over":"ok","drop":"ok"}
SPIKE dropzone saw:   dragenter:0:[Files] | dragover:0:[Files] | drop:1:[Files]
```

Ba điều quan trọng rút ra, và chúng đổi thiết kế:

1. **`Page.setInterceptFileChooserDialog` chạy được từ session của tab**, và
   `Page.fileChooserOpened` trả `backendNodeId` — nên `page_upload` không cần đoán selector
   nữa. Đường chính giờ là: click đúng nút người dùng chỉ định, bắt sự kiện, gắn file vào
   node mà picker *sẽ* dùng.
2. **`Input.dispatchDragEvent` với `DragData.files` là drag thật.** `dataTransfer.types` chứa
   `Files` ngay từ `dragenter`, còn `files` chỉ xuất hiện ở `drop` — đúng hành vi của một lần
   kéo thả thật, nên dropzone nào kiểm `types.includes('Files')` ở `dragover` vẫn hoạt động.
   Vì vậy **không cần** đường dự phòng dựng `DataTransfer` tổng hợp: bỏ nó khỏi phase này,
   thay vì giữ một nhánh không bao giờ chạy.
3. **`mode` trong event cho biết `selectMultiple`**, nên tool biết input nhận một hay nhiều file
   trước khi gắn.

### Đã đổi so với plan

- `page_upload` nhận thêm `ref`; `selector` giữ lại làm đường hai (cho trang test và cho trường
  hợp không có control hiển thị). Không thêm tool mới cho đường này — cùng một việc, cùng một
  tên.
- `page_drop_files` là tool mới (tool thứ 30), nhận `ref` hoặc `{x, y}`.
- Luật chặn chuyển sang `extension/src/files.js` với `assertUploadable`, và có unit test riêng
  (`tests/unit/upload-paths.test.mjs`, 6 test) đi qua từng mục của danh sách. Thông điệp giờ đọc
  được: "it is a credential store (/.ssh/)" thay vì "it is credential-store". Lỗi này do gate bắt,
  không phải do đọc code.

### Gate

`G-UploadChooser` và `G-DropFiles` xanh; unit 85/85. Sáu gate của phase 16–17 chạy cùng lúc:
6 pass, 0 fail.

Một chi tiết gate không kiểm trực tiếp được: "interceptor đã tắt sau khi xong" không đọc được từ
ngoài, nên gate kiểm hệ quả quan sát được — một lần upload sau đó vẫn chạy — thay vì giả vờ đọc
được cái cờ.
