---
phase: 04
name: element-model
title: Mô hình element dùng chung — tên, role, shadow DOM, iframe, thứ tự đọc
status: done
priority: P1
depends_on: [02]
files_owned:
  - extension/src/walker.js
  - extension/src/find.js (findElements; pageText chỉ dùng hàm tên chung)
  - scripts/build.mjs (nếu cần sinh hàm tự chứa)
  - tests/e2e/find.spec.mjs, shadow.spec.mjs, iframe.spec.mjs, truncation.spec.mjs, sensitive.spec.mjs
findings: [R-4, R-5, R-6, R-15, R-16, R-21, I-6, I-7, I-18]
---

# Phase 04 — Mô hình element dùng chung

## Vấn đề gốc

Cùng một quy tắc đang được chép ở nhiều nơi, và các bản sao đã lệch nhau:

- Tên element được tính ở 4 chỗ: `walker.js:115`, `find.js:54`, `hitTest` (`walker.js:1217`) và
  `walker.js:655`. Ba chỗ dùng `textContent`, nên nội dung đã gõ vào `textarea` và
  `contenteditable` tới tay agent (R-6).
- Role được tính ở 2 chỗ. Bản của `find` không có role ngầm định, nên `role:"heading"` luôn rỗng
  (R-16).
- Hình học chỉ đúng ở top document: hit-test trả về shadow host (I-6), không cuộn được tới iframe
  nằm dưới mép màn hình (I-7), và xác minh cuộn không thấy scroller trong shadow DOM (I-18).

Phase 02 đã gom `fieldFacts`. Phase này gom phần còn lại.

## Yêu cầu

### A. Hàm dùng chung, vẫn tự chứa khi inject

Hàm inject bằng `executeScript` phải tự chứa. Hai cách:

- (a) Mỗi hàm inject nhận các helper như một chuỗi nguồn và `eval`. Không được: CSP của extension
  cấm.
- (b) **Đề xuất:** `scripts/build.mjs` sinh ra các hàm inject bằng cách nối nguồn của
  `extension/src/dom-common.js` (gồm `accessibleName`, `roleOf`, `isRendered`, `walkComposed`,
  `elementFromPointDeep`) vào thân từng hàm. Unit test kiểm tra hàm đã sinh không tham chiếu tên
  nào ở module scope.

### B. Tên và role (R-6, R-15, R-16, R-4)

- `accessibleName(el)`: aria-labelledby, aria-label, label, alt, title. Với `textarea`, `select`
  và `isContentEditable` thì **không bao giờ** dùng `textContent`. `input[type=submit|button|reset]`
  dùng `value`, vì đó là nhãn chứ không phải dữ liệu.
- `roleOf(el)`: role ngầm định theo HTML-AAM cho heading, img, listitem, link, button, textbox,
  combobox, checkbox, radio, table, row, cell và các role khác.
- Bỏ `option`/`optgroup` nằm trong `select` khỏi outline. Select không có label lấy tên từ option
  đang chọn hoặc để rỗng.

### C. Duyệt composed tree (R-16, I-6, I-7, I-18)

- `page_find` duyệt open shadow root, closed shadow root (qua `chrome.dom.openOrClosedShadowRoot`)
  và iframe cùng origin, cộng frame offset vào box.
- `elementFromPointDeep(x, y)`: gọi `elementFromPoint` trên document, rồi lặp xuống
  `shadowRoot.elementFromPoint` khi gặp host. `reaches()` so sánh xuyên ranh giới shadow qua
  `getRootNode().host`.
- Cuộn tới phần tử trong iframe: kiểm tra rect đã quy về top so với viewport của top, gọi
  `scrollIntoView` cho từng `frameElement` từ trong ra ngoài, và **tính lại** `offsetToTop` sau
  khi cuộn.
- Xác minh cuộn chỉ xét phần tử có `overflow` là auto/scroll, ưu tiên chuỗi tổ tiên của phần tử
  dưới điểm cuộn (xuyên shadow), bỏ giới hạn 60 phần tử, và chờ `scrollend` hoặc 3 frame.

### D. Snapshot (R-5, R-21)

- Sắp outline theo thứ tự document (dùng trường `order` đã có, đang bị bỏ).
- Container có các con đều là inline thì phát text của cả câu, ví dụ
  `<p>Price: <b>$5</b> per month</p>` thành "Price: $5 per month".
- Kiểm tra `diag.truncated` ở đầu thân mọi vòng lặp duyệt con, để giới hạn node/thời gian là giới
  hạn cứng.

## Gate

1. Snapshot, find và `page_cursor_position` trên `textarea` và `contenteditable` có nội dung: không
   có chuỗi nội dung đó (R-6).
2. `page_find role:"heading"` tìm thấy `h1`–`h6`; tìm được nút trong shadow root mở và đóng (R-16).
3. Select 120 option thì outline có đúng 1 dòng combobox (R-4).
4. Fixture có text xen kẽ control: thứ tự dòng đúng thứ tự document, và có cụm
   "Price: $5 per month" (R-5).
5. `page_click` theo ref vào button trong open shadow root chạy được `onclick` (I-6).
6. Iframe cùng origin đặt sau spacer cao 1500 px: click theo ref thành công (I-7).
7. Scroller trong shadow root và trang có 100 dòng ellipsis: `via:'wheel'`, không cuộn lần hai
   (I-18).
8. `input type=submit value="Sign in"` có trong `page_get_text` và snapshot (R-15).

## Rủi ro

- Đổi tên element làm ref và tên trong outline thay đổi, nên test e2e cũ dựa vào tên có thể phải
  cập nhật. Chỉ cập nhật khi tên mới đúng hơn, ghi rõ trong commit.
- Thêm bước build cho hàm inject: e2e đang load `extension/` trực tiếp. Nếu dùng (b), hàm sinh ra
  phải được commit, hoặc harness phải chạy build trước. Đề xuất commit file sinh ra, kèm unit test
  kiểm nó khớp với nguồn.

## Kết quả (2026-12-14)

- `extension/src/dom-common.js` là mô hình element dùng chung: `accessibleName`, `roleOf` (role
  ngầm định theo HTML-AAM), `textOf` (bỏ qua field), `fieldLabel`, `walkComposed` (light DOM, shadow
  root mở và đóng, iframe cùng origin), `elementFromPointDeep`, `containsComposed`, `scrollState`.
  `refs.inject` nạp file này vào isolated world trước mỗi hàm inject, nên không cần bước build.
- Snapshot: thứ tự document, câu inline thành một dòng, không có dòng option của select, giới hạn
  node và thời gian kiểm tra ở từng con, shadow root đóng trên mọi host.
- Find, hit test, cursor: tên lấy từ mô hình chung, không còn nội dung đã gõ; find duyệt composed
  tree và tìm theo role trên mọi element. Click xuyên shadow root; ref trong iframe dưới màn hình
  được cuộn tới và đo lại offset.
- Xác minh cuộn chỉ xét scroll container thật (overflow auto/scroll), xuyên shadow root, không giới
  hạn 60, chờ 3 frame cho wheel.
- `fieldLabel` là quy tắc label duy nhất cho facts nhạy cảm (snapshot, resolveRef, focusedField,
  find), có thêm `aria-describedby`. Đây là phần gộp facts còn nợ của phase 02.
- Gate: `tests/e2e/element-model.spec.mjs` (8 gate, cả 8 đỏ trên code cũ), gates 157/157.
- **Lệch so với plan:** dùng file nạp vào isolated world thay cho phương án (b) sinh code bằng
  `scripts/build.mjs`. Cờ `hidden`/`sensitive` của find (phase 03) nằm chung commit này vì cùng
  chỗ sửa trong `find.js`.
