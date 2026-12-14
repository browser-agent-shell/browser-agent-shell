---
phase: 02
name: input-truth-and-safety
title: Tool nhập liệu — kiểm tra phần tử nhận focus, phím thật, lease theo từng bước
status: done
priority: P0
depends_on: []
files_owned:
  - extension/src/input.js
  - extension/src/sensitive.js
  - extension/src/walker.js (chỉ resolveRef.form, formFacts, hàm facts mới)
  - extension/src/sw.js (pageType, pageKey, pageHoldKey, mouse_*, ACTION_TOOLS/RELEASE_TOOLS)
  - tests/e2e/sensitive.spec.mjs, pointer.spec.mjs, focus.spec.mjs
  - tests/unit/sensitive.test.mjs
findings: [I-1, I-2, I-5, I-9, I-10, I-11, I-12, I-20, I-21, R-9]
decisions: [D3, D7]
---

# Phase 02 — Tool nhập liệu: trung thực và an toàn

## Yêu cầu

### A. Kiểm tra phần tử thật sự nhận focus (I-1, I-12, D7)

- `pageType` click tại điểm `hitTarget` trả về (giống `pageClick`), không tại `resolved.center`
  đã cũ.
- Sau cú click và **trước** khi gõ hoặc xoá, inject một hàm đọc `document.activeElement`. Hàm này
  đi xuyên shadow root (`activeElement.shadowRoot.activeElement…`) và iframe cùng origin.
  - Chạy `inspectSensitivity` trên facts của phần tử đó. Nhạy cảm thì trả `SENSITIVE_FIELD`, không
    gõ gì.
  - Phần tử đó phải là phần tử của ref hoặc nằm trong nó, hoặc là `control` của label được ref
    trỏ tới. Nếu không thì trả `FOCUS_MISMATCH` kèm role và tên của phần tử đang focus.
- Sau khi gõ, đọc lại và trả `valueMatches: true|false`. Không trả nội dung, nhất là với trường
  nhạy cảm.

### B. Một hàm facts dùng chung (I-5)

- Gộp `formFacts` (`walker.js:182`) và `resolveRef.form` (`walker.js:666`) thành một hàm tự chứa
  `fieldFacts(el)`. Hàm điền `label` từ `el.labels`, `aria-labelledby` và `aria-describedby`.
- `sensitive.js` dùng `label` (đã có sẵn chỗ đọc ở `:84`). Thêm unit test cho các ca chỉ có label:
  "CVV", "Card number", "Mã OTP", "Security code".

### C. Phím thật (I-2, I-20)

- Enter gửi `keyDown` kèm `text:'\r'` và `unmodifiedText:'\r'`. Space gửi kèm `text:' '`. Ký tự đơn
  gửi `keyDown` kèm `text`.
- Thay bảng phím bằng một bảng đầy đủ theo layout US: Home, End, PageUp, PageDown, F1–F12, Insert,
  số, dấu câu với `code` và `windowsVirtualKeyCode` đúng.
- Trên macOS, phím tắt Cmd+A/C/V/X/Z gửi kèm `commands`
  (`selectAll`, `copy`, `paste`, `cut`, `undo`).
- `submit:true` chỉ báo `submitted:true` khi thấy bằng chứng: sự kiện `submit`, có document mới,
  hoặc URL đổi trong 1 s. Không thấy thì `submitted:false, reason:'no-effect'`.
- Schema `page_key` liệt kê các phím được hỗ trợ trong mô tả. Phím lạ trả `BAD_ARGS` kèm gợi ý.

### D. Lease và Pause theo từng bước (I-11, I-21)

- Vòng gõ perKey và vòng xoá (`clearField`, tối đa 500 lần) kiểm tra `lease.isHeld()` và
  `!paused` sau mỗi ký tự. Mất quyền thì dừng, trả `LEASE_LOST` kèm `inserted: n`.
- `pageUpload`, `pageDropFiles`, `pageDownload` (phần click), `pageMouseMove`, `pageClipboard` và
  `pageNavigate` gọi `holdLease` và `withAction`. `pageMouseUp` được miễn khi đang nhả một nút do
  agent tự giữ.

### E. Chuột cấp thấp (I-9, I-10, R-9, D3)

- Thêm `page_mouse_move` vào `RELEASE_TOOLS`. Khi đang giữ nút (`heldPress`), `mouseMove` gửi
  `buttons:1`, cập nhật `heldPress.x/y`, và overlay ở trạng thái `holding`.
- Lưu vị trí con trỏ cuối theo từng tab (cập nhật bởi click, move, drag). `mouseMove` nội suy từ
  điểm đó tới đích, có easing, đúng như mô tả tool.
- Bỏ `page_wait_for` khỏi `ACTION_TOOLS` (D3).

## Gate

1. `sensitive.spec`: `<label for=pw>Password</label><input type=password id=pw>`, gọi `pageType`
   bằng ref của label: trả `SENSITIVE_FIELD`, `pw.value === ''`. Hiện đang đỏ (I-1).
2. `sensitive.spec`: input chỉ có `<label for>CVV</label>` bị từ chối (I-5).
3. Form thuần HTML có một input, `page_type submit:true`: sự kiện `submit` chạy đúng một lần và
   kết quả `submitted:true`. Form chặn submit bằng `preventDefault` không có tác dụng gì: kết quả
   `submitted:false` (I-2).
4. `page_key Enter` trong textarea tạo `\n`. `page_key Home` không báo "unknown key" (I-20).
5. Ô input nằm dưới header `position:sticky`: giá trị vào đúng ô, `valueMatches:true` (I-12).
6. Người dùng click sang ô khác giữa lúc gõ perKey 200 ký tự: việc gõ dừng lại, trả `LEASE_LOST`,
   ô của người dùng không nhận ký tự nào (I-11).
7. Slider dùng pointer events kéo được bằng ba lời gọi riêng mouse_down, mouse_move, mouse_up. Các
   `pointermove` có toạ độ tăng đơn điệu (I-9, I-10).
8. mouse_down, wait_for, mouse_up: trang nhận đúng một cặp pointerdown/pointerup, log không có
   `orphan-press` (R-9).

## Rủi ro

- Kiểm tra focus có thể từ chối một số editor tự chuyển focus sang iframe hoặc phần tử ẩn (ví dụ
  CodeMirror, Monaco). Cho phép phần tử focus nằm trong cùng "editor root" (contenteditable gần
  nhất hoặc `role=textbox`). Gate 5 và thêm một fixture contenteditable.
- Gửi `text` kèm keyDown có thể làm một số trang nhận ký tự hai lần nếu đang dùng `insertText`
  song song. Chỉ áp cho `page_key` và Enter/Space, không đổi đường `insertText` của `page_type`.

## Kết quả (2026-12-14)

- `page_type` click tại điểm hit-target, rồi kiểm tra phần tử đang focus (`focusedField` trong
  `walker.js`, đi xuyên shadow root và iframe cùng origin): nhạy cảm thì `SENSITIVE_FIELD`, không
  liên quan thì `FOCUS_MISMATCH`. Sau khi gõ trả `valueMatches`.
- Facts có `label` (từ `el.labels` và `aria-labelledby`) ở cả snapshot lẫn resolveRef.
- Phím: Enter/Space có `text`, bảng phím US đầy đủ (`keySpec`), lệnh Cmd trên macOS, phím lạ liệt
  kê phím được hỗ trợ. `submitted` chỉ đúng khi có bằng chứng (`submitEvidence`), không thì
  `submitted:false, reason:'no-effect'`.
- Gõ perKey và xoá dừng khi mất lease hoặc pause (`inserted`/`cleared` trong lỗi).
- `page_mouse_move` mang nút đang giữ, nội suy từ vị trí con trỏ cuối, thuộc `RELEASE_TOOLS`.
  `page_wait_for` ra khỏi `ACTION_TOOLS` (D3).
- Gate: `tests/e2e/input-truth.spec.mjs` (7 gate, cả 7 đỏ trên code cũ), unit nhạy cảm theo label.
- **Lệch so với plan:**
  - `formFacts` và `resolveRef.form` chưa gộp thành một hàm. Hai hàm được inject riêng nên không gọi
    chung được; cả hai giờ tính `label` theo cùng một cách. `aria-describedby` chưa đọc.
  - `pageNavigate` chưa gọi `holdLease`; chuyển sang phase 05 cùng guard điều hướng.
