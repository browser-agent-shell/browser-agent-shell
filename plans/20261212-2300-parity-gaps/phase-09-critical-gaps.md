---
phase: 09
name: critical-gaps
title: Việc thiếu làm sản phẩm hỏng — dialog CDP, báo truncation, grant thật cho frame
depends_on: []
blocks: [10, 11, 12, 13]
files_owned:
  - extension/src/dialog.js
  - extension/src/refs.js
  - extension/src/sw.js
  - extension/src/walker.js
  - shared/mcp-tools.mjs
  - daemon/mcp/server.mjs
  - tests/e2e/dialog.spec.mjs
  - tests/e2e/truncation.spec.mjs
gate: G-Dialog, G-Truncation, G-FrameGrant
---

# Phase 09 — Ba việc thiếu làm sản phẩm hỏng

Đây là phase duy nhất mà thiếu nó thì extension **hỏng trên trang bình thường**, không phải chỉ
thiếu tính năng. Nguồn: `docs/parity-with-claude-in-chrome.md` §2 nhóm P0.

## Vì sao ba việc này, không phải việc khác

| Việc | Nếu không làm |
| --- | --- |
| `Page.handleJavaScriptDialog` | Một `alert()` hoặc `confirm()` chặn **mọi** dispatch sau đó. Agent gặp trang có confirm sẽ treo, không có tool nào gỡ, và không có lỗi nào nói vì sao. |
| Báo truncation | Agent tưởng đã thấy hết trang trong khi walker đã cắt. Nó kết luận sai rồi báo user — kiểu sai nguy hiểm nhất vì không ai thấy. |
| `page_frames` trả grant thật | `docs/security-model.md` nói "mỗi frame cần grant riêng" nhưng code trả `granted: null` cứng. Tài liệu đang hứa một điều code không làm. |

## Task

### T09.1 — Dialog: phát hiện và xử lý

`extension/src/dialog.js`:

```js
export function install(tabId)          // bật Page.enable + lắng nghe Page.javascriptDialogOpening
export function pending(tabId)          // { type, message, defaultPrompt, hasBrowserHandler } | null
export async function accept(tabId, promptText)
export async function dismiss(tabId)
```

Bắt buộc:

1. Ngay sau khi attach, gọi `Page.enable` và bật `Page.setInterceptFileChooserDialog`? **Không** —
   chỉ `Page.enable`.
2. Khi `Page.javascriptDialogOpening` tới: đặt overlay sang trạng thái `confirm`, nhãn
   `Waiting for you to confirm send` **chỉ khi** đó là dialog của một action đang chạy; còn lại nhãn
   `A dialog is open on this page`.
3. Ghi log `{ step: 'dialog-open', tabId, kind, message }` — message là text của trang nên **không**
   được đưa vào audit của daemon, chỉ vào log cục bộ của extension.
4. Mọi action khác trong lúc dialog mở phải trả `DIALOG_OPEN` kèm gợi ý, thay vì treo hoặc dispatch
   vào khoảng không.
5. Không tự `accept` bao giờ. Dialog là hành động không thể hoàn tác (submit, xoá, rời trang), nên
   chỉ user hoặc một tool tường minh mới được trả lời.

Tool mới:

```
page_dialog { tabId?, action: 'status' | 'accept' | 'dismiss', promptText? }
```

`accept` phải qua confirm giống submit (phase 07 T07.3), vì nó chính là submit trong nhiều trang.

### T09.2 — Báo truncation

`walker.js` đã có `diagnostics.timedOut`; thêm:

```js
diagnostics.truncated = boolean
diagnostics.shown      = number   // số node thực sự có trong outline
diagnostics.total      = number   // số node đã đếm được trước khi cắt
diagnostics.reason     = 'time' | 'nodes' | 'depth' | null
```

`page_snapshot` trả kèm, và `daemon/mcp/server.mjs` `wrapSnapshotResult` phải đặt câu này **ngoài**
envelope (là dữ liệu cấu trúc, không phải text của trang):

> `Snapshot truncated (reason): showing N of M elements. Scroll or narrow the page, then snapshot again.`

Điều kiện: nếu `truncated === true` thì agent **phải** thấy câu đó; nếu không thì agent không có cách
nào biết.

### T09.3 — `page_frames` trả grant thật

`pageFrames` hiện trả `granted: null`. Sửa: với mỗi frame, `await grant.hasGrant(origin)` và trả
`granted: true|false`. Kèm `sameOriginAsTop: boolean`.

Đồng thời sửa `docs/security-model.md` §"Known gaps" cho khớp: nếu iframe chưa có grant thì nói rõ
là hiện **chưa** chặn được action trong iframe (vì content script chỉ ở top frame), và phase 11 mới
là chỗ đóng lỗ đó.

## Verification

```sh
npm run test:dialog
npm run test:truncation
```

`dialog.spec.mjs`:

1. Trang gọi `confirm()` khi bấm nút. Agent click nút.
2. Trong ≤ 500 ms: overlay đổi nhãn, `page_dialog status` trả `{ open: true, kind: 'confirm' }`.
3. Action khác (click lần nữa) trả `DIALOG_OPEN`, không treo, không dispatch.
4. `page_dialog dismiss` → trang thấy `false`, dialog đóng, action sau chạy được.
5. `alert()` và `prompt()` cũng được nhận đúng loại.
6. Không có đường nào tự accept: kiểm bằng cách chờ 2 s và xác nhận dialog vẫn mở.

`truncation.spec.mjs`:

1. Trang 20 000 element → snapshot có `truncated: true`, `shown < total`, `reason` khác null.
2. Kết quả qua MCP **phải** chứa câu thông báo truncation.
3. Trang nhỏ → `truncated: false`, và **không** có câu thông báo đó (không được nhiễu agent).

## Done criteria

- [ ] `G-Dialog` xanh: dialog không làm treo action nào, không tự accept
- [ ] `G-Truncation` xanh: agent luôn biết khi bị cắt
- [ ] `page_frames` trả `granted` thật, không còn `null`
- [ ] `docs/security-model.md` khớp với hành vi thật của iframe
- [ ] `docs/parity-with-claude-in-chrome.md`: ba dòng P0 đổi trạng thái, kèm tên gate

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| `Page.javascriptDialogOpening` chỉ tới khi `Page.enable` đã bật **trước** khi dialog mở | Bật ngay trong `attach()` của debugger, không phải trong `page_snapshot` |
| Dialog của `beforeunload` không có handler mặc định | Kiểm loại dialog trước khi quyết định nhãn; `beforeunload` là `confirm` |
| Cắt theo depth/số node có thể cắt giữa một cụm form | Ưu tiên cắt theo thời gian trước, theo node sau; ghi `reason` để agent biết vì sao |
