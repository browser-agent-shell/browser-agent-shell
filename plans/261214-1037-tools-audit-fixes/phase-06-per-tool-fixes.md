---
phase: 06
name: per-tool-fixes
title: Lỗi riêng từng tool
priority: P1–P2
depends_on: [03, 04]
files_owned:
  - extension/src/capture.js, wait.js, console.js, auth.js, clipboard.js, dialog.js, files.js
  - extension/src/find.js (pageText)
  - extension/src/sw.js (pageScreenshot, pageWaitFor, pageConsole, pageAuth, pageSelect, pageDropFiles, pageDrag, pageClick retry)
  - extension/src/input.js (drag)
  - daemon (chỉ realpath cho upload)
  - tests/e2e tương ứng
findings: [R-2, R-8, R-11, R-12, R-13, R-14, R-20, I-3, I-4, I-13, I-17, I-19, I-22, I-23, I-24, I-28, P-18]
decisions: [D2]
---

# Phase 06 — Lỗi riêng từng tool

Mỗi mục độc lập, có thể chia thành nhiều commit. Mỗi mục: gate đỏ trước, rồi sửa.

## Bảo mật (làm trước)

| Mã | Tool | Sửa | Gate |
| --- | --- | --- | --- |
| I-4 | page_auth | Chỉ trả credential khi `origin(url) === authChallenge.origin` và `source !== 'Proxy'`; còn lại `CancelAuth` và báo origin đã gặp | Redirect 127.0.0.1 → localhost: lỗi, server không nhận header `authorization` |
| I-3 | page_auth | `state:'rejected'` là lỗi "server rejected those credentials"; `CancelAuth` cho request đang treo; xoá khối lặp và nhánh chết ở `auth.js:141-155` | Sai mật khẩu trong **browser context mới**: lỗi khớp `/rejected those credentials/`. Sửa test cũ đang pass sai lý do |
| I-13 | page_clipboard | Chuyển sang offscreen document của extension (reason `CLIPBOARD`); trang không bao giờ thấy dữ liệu | Trang hook `navigator.clipboard.readText` và `Promise.prototype.then`: hook không ghi nhận gì |
| I-24 | page_upload, page_drop_files | Daemon `realpath` rồi mới kiểm tra; mở rộng danh sách chặn (profile Chrome, `.npmrc`, `.pypirc`, `.config/gh`, `*.pem/*.key/*.p12`, `.envrc`, `.password-store`) | Symlink trỏ vào `~/.ssh/id_rsa` bị từ chối |
| I-28 | page_drop_files | Listener xác minh chạy trong isolated world, gắn cho cả frame cùng origin, lấy target theo `composedPath` | Drop vào iframe cùng origin được xác nhận; trang ghi đè `__casDrop` không giả được kết quả |
| I-23 | page_select | Kiểm nhạy cảm (`cc-exp-*`); validate hết `values` trước khi set; tuỳ chọn `replace` (mặc định true); từ chối select disabled | `autocomplete=cc-exp-month` bị từ chối; giá trị thứ hai sai thì không giá trị nào được chọn |
| I-22 | page_dialog | Thêm `kind` (mặc định `confirm`), chỉ trả lời dialog đúng loại; `beforeunload` cần intent riêng | Arm `confirm` không tự trả lời `beforeunload` |

## Đọc trang

| Mã | Tool | Sửa | Gate |
| --- | --- | --- | --- |
| R-2 | page_screenshot (ref) | Cộng `cssVisualViewport.pageX/pageY` vào clip, hoặc `captureBeyondViewport:false` khi element trong viewport | Fixture 3000 px, cuộn 1000 px, chụp ref khối đỏ: pixel giữa ảnh là đỏ |
| R-20 | page_screenshot | Lấy `cssLayoutViewport` từ `Page.getLayoutMetrics` để điền `cssWidth/cssHeight` và `dpr` thật | Chạy headful với `deviceScaleFactor:2`: `pixelWidth / cssWidth === 2` |
| R-8 | page_wait_for | `hidden` = `count === 0` hoặc mọi phần tử không hiển thị (theo `checkVisibility()`, bỏ `offsetParent`); thêm `state:"detached"` | Spinner bị `remove()`: thành công; modal fixed đang hiện: không báo hidden |
| R-11 | page_console | Gắn `documentId` thật cho từng entry (theo `webNavigation.onCommitted`), lọc lúc đọc thay vì xoá; trả `capturingSince` và `documentId` | Click link sang trang ném lỗi lúc load: chỉ có lỗi trang mới; snapshot rồi click, lỗi vẫn còn |
| R-12 | page_get_text | Chỉ nhận `article` khi trang có đúng một; nhận `<main>` ở mọi độ dài nếu có text; trả `regionChars`, `bodyChars`, và `note` khi vùng nhỏ hơn nhiều so với body | Trang 3 `<article>`: có cả 3 bài; trang xác nhận ngắn có footer dài: có mã đơn hàng |
| R-13 | page_get_text | Đếm `skipped.editableRegions` và `skipped.editableChars` (D2) | Fixture contenteditable: `editableRegions === 1` |
| R-14 | page_get_text | Trả `textHash` và `location.href`; nhận `expectHash`, báo `changed:true` khi lệch; khi hết thời gian thì `nextOffset` tiếp tục được từ chỗ dừng | Đổi DOM giữa hai lần gọi: lần sau báo `changed:true` |
| R-15 | page_get_text | Bỏ text `opacity:0` và mẫu visually-hidden, hoặc sửa mô tả cho đúng (phần nhãn submit đã làm ở phase 04) | Thêm vào `G-ReadText-Visible` |

## Thao tác

| Mã | Tool | Sửa | Gate |
| --- | --- | --- | --- |
| I-17 | page_click | Chỉ retry khi hitTest cho thấy đích đã dịch chuyển; nếu không thì báo `viewportChanged:true` | Button gọi `requestFullscreen`: `onclick` chạy đúng một lần |
| I-19 | page_drag | Dùng `Input.setInterceptDrags` và `Input.dispatchDragEvent` cho HTML5 DnD; báo `html5Drag` | Chạy **headful**: danh sách `draggable=true` đổi thứ tự. Không tái hiện được thì ghi lý do và đóng |
| P-18 | resize_window | (Làm ở phase 05, mục C.) | — |

## Rủi ro

- Offscreen document cho clipboard cần thêm permission `offscreen` vào manifest. Đây là một dòng
  reviewer của Chrome Web Store sẽ hỏi; ghi lý do trong SECURITY.md.
- `Input.setInterceptDrags` thay đổi cách mọi thao tác kéo hoạt động. Chỉ bật khi trang có
  `draggable`, và giữ đường mouse event cũ làm mặc định.
