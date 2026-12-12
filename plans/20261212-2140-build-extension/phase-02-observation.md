---
phase: 02
name: observation
title: Observation — DOM walker, refs, và chẩn đoán bug snapshot rỗng
depends_on: [00]
blocks: [07]
parallel_with: [01]
files_owned:
  - extension/src/walker.js
  - extension/src/refs.js
  - tests/e2e/stale-ref.spec.mjs
  - tests/e2e/snapshot-spa.spec.mjs
  - docs/b3-diagnosis.md
gate: G-Stale, G-Isolation (phần page không đọc được refs)
---

# Phase 02 — Observation

## Mục tiêu

Đọc trang đủ tốt để agent hành động được, **và** tìm ra nguyên nhân thật của bug B3 (snapshot rỗng
trên canva.com / platform.deepseek.com) thay vì sửa mò.

Phase này cố ý chia làm hai: **đo trước**, rồi mới sửa. Bug B3 đã từng bị tôi chẩn đoán sai một lần
(tôi đổ cho `checkVisibility()` mà chưa có bằng chứng), nên plan bắt buộc phải có bước phân biệt giả
thuyết.

## Phạm vi

Có:
- Walker DOM → outline + `[eN]` refs.
- Ref store: gắn `documentId`, ref cũ fail closed.
- Shadow DOM mở, slot `assignedNodes`.
- Phát hiện field nhạy cảm (dùng lại ở phase 07).
- Chẩn đoán B3 với 3 giả thuyết.

Không có:
- Điều khiển input (phase 01).
- Overlay (phase 03).

## Task

### T02.1 — Chẩn đoán B3 trước khi sửa

Viết `docs/b3-diagnosis.md` với **ba** giả thuyết và một phép thử phân biệt cho mỗi cái. Không được
sửa `walker.js` trước khi có kết quả.

| # | Giả thuyết | Phép thử phân biệt | Dấu hiệu nếu đúng |
| --- | --- | --- | --- |
| H1 | `checkVisibility({checkOpacity,checkVisibilityCSS})` trả false cho container chính → walker bỏ cả subtree | Thêm biến thể walker **chỉ dùng** `offsetWidth>0 && offsetHeight>0`, chạy trên cùng trang, so số node | biến thể 2 trả nhiều node hơn hẳn |
| H2 | Nội dung chính nằm trong **shadow root đóng** | Đếm `document.querySelectorAll('*').length` so với số node walker thấy; đối chiếu `element.shadowRoot === null` trên các host nghi vấn | DOM thật nhiều node, walker thấy ít, host có `shadowRoot === null` |
| H3 | Trang render **sau** khi snapshot chạy (hydration muộn) | Snapshot tại t=0, 500, 1500, 4000 ms sau `DOMContentLoaded` | số node tăng dần theo thời gian |

Phép thử dùng chính harness của phase 00, ghi kết quả vào bảng trong `docs/b3-diagnosis.md`.
Nếu hai giả thuyết cùng đúng thì ghi cả hai; nếu không cái nào đúng thì **ghi là chưa biết** và mở
H4 — không được chọn bừa.

### T02.2 — Walker

`extension/src/walker.js`, chạy trong page qua `chrome.scripting.executeScript`, **tự chứa** (không
import — hàm bị serialize rồi eval lại):

```js
export function snapshotPage({ budget = 50000, depth = 15, origin }) { … }
```

Khác chromewhale ở ba điểm, mỗi điểm có lý do:

1. **Không bỏ subtree khi fail visibility.** Nếu container không hiển thị, vẫn đi xuống nhưng đánh
   dấu `hidden` — tránh mất cả trang vì một wrapper. (Chỉ bật nếu H1 đúng.)
2. **Trả `diagnostics`**: `{ totalNodes, visibleNodes, skipped: {ariaHidden, notVisible, shadowClosed}, ms }`
   để lần sau không phải đoán nữa.
3. **Budget theo thời gian** (1.5 s) chứ không chỉ theo số element — trang lớn không được treo tab.

### T02.3 — Ref store

`extension/src/refs.js`:

```js
export function refFor(element)      // [eN], map yếu
export function elementFor(ref, documentId)
export function invalidate(documentId)
```

Yêu cầu:
- Ref **không bao giờ tái sử dụng** trong cùng document — ref cũ trả `stale: true`, không trỏ nhầm.
- Khoá theo `documentId` lấy từ `chrome.webNavigation.getFrame`, không theo `tabId`.
- Dùng `WeakRef` + dọn định kỳ như Claude in Chrome.

### T02.4 — Phát hiện field nhạy cảm

Module thuần, test được không cần browser:

```js
export function isSensitive(el) // password, hidden, one-time-code, cc-*, webkitTextSecurity
```

Bắt buộc kiểm cả `-webkit-text-security` và `font-family` chứa `text-security` — nhiều site ẩn chữ
mà không dùng `type="password"`.

## Verification

```sh
npm run test:stale-ref
npm run test:e2e -- snapshot-spa
```

`stale-ref.spec.mjs`:
- Snapshot → lấy `[e3]` → navigate → dùng lại `[e3]` → phải trả `stale`, **không** click element nào
- Ref không tái sử dụng: ref của snapshot 2 khác ref của snapshot 1 cho cùng element

`snapshot-spa.spec.mjs`:
- Trang tĩnh (Wikipedia) → ≥ 200 element, có text
- Trang SPA dựng tại chỗ (React render sau 800 ms) → phải thấy nội dung sau retry
- Trang có shadow root đóng → `diagnostics.skipped.shadowClosed > 0`, không im lặng trả rỗng

## Done criteria

- [ ] `docs/b3-diagnosis.md` có kết quả cho cả ba giả thuyết, kèm số đo
- [ ] Nếu tìm ra nguyên nhân: `walker.js` có fix tương ứng + test tái hiện được bug cũ
- [ ] Nếu không tìm ra: ghi rõ "chưa biết" và bật `diagnostics` để lần sau đo
- [ ] `G-Stale` xanh
- [ ] `isSensitive` có ≥ 12 unit test, gồm `-webkit-text-security`

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| Sửa mò theo giả thuyết đầu tiên | Bắt buộc làm T02.1 trước; ghi kết quả cả ba |
| Hàm walker dùng closure bên ngoài → `executeScript` fail im lặng | Test inject trên 3 trang; nếu fail, hàm phải throw chứ không trả rỗng |
| Trang rất lớn làm treo tab | Budget thời gian 1.5 s, cắt theo depth |

## Bàn giao

Phase 07 cần `isSensitive` và `refs.js`. Phase 03 không phụ thuộc phase này.
