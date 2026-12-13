---
phase: 16
name: form-controls
title: Điều khiển form thật — select, date/time, contenteditable không ARIA
depends_on: [15]
priority: P0
files_owned:
  - shared/mcp-tools.mjs
  - extension/src/sw.js
  - extension/src/walker.js
  - extension/src/input.js
  - extension/src/bridge-client.mjs
  - README.md
  - tests/unit/tools-schema.test.mjs
  - tests/e2e/select.spec.mjs
  - tests/e2e/date-field.spec.mjs
  - tests/e2e/rich-text.spec.mjs
gate: G-Select, G-DateField, G-RichText
---

# Phase 16 — Form controls

## Vấn đề (đo được, không phải suy đoán)

Probe trên một trang thật (`.tmp/probe-select.spec.mjs`, `.tmp/probe-forms.spec.mjs`):

```
outline:  [{"ref":"e1","role":"combobox","tag":"select","name":"Alpha Beta Gamma"},
           {"ref":null,"role":"text","tag":"option","name":"Alpha"}, ... ]
click option Beta  → ShellError: page_click takes either a ref or {x, y}
click select, ArrowDown, Enter → value: "a"   (không đổi)
type "2026-12-25" vào input[type=date] → value: ""   (không báo lỗi)
contenteditable rỗng, không role/aria-label → không có trong outline
```

Ba lỗi riêng biệt, cùng một gốc: **giá trị của một số control không đi qua đường gõ phím**.

- `<select>`: popup do trình duyệt vẽ, không nằm trong DOM. Không click được, và
  `ArrowDown`/`Enter` không tới được vì focus nằm trên phần tử `select` nhưng popup là UI
  native của Chrome. Đây là gap nặng nhất: select có ở gần như mọi form.
- `input[type=date|time|month|week|datetime-local|color]`: `Input.insertText` không đặt được
  giá trị cho các loại này, và **không báo lỗi** — `page_type` trả `ok` trong khi `value` rỗng.
  Đây là kiểu im lặng nguy hiểm nhất: agent tưởng đã điền.
- `contenteditable` không khai `role`: walker chỉ emit khi có role/aria. Ô soạn của Grok có
  `role="textbox"` nên có ref; editor cũ hơn thì không, và agent mù hoàn toàn.

## Task

### T16.1 — `page_select`

Tool mới, `group: 'act'`, một trong ba cách chọn: `value`, `label`, hoặc `index`.

- Resolve ref → phần tử phải là `select` (hoặc có `role="listbox"` với option con là DOM thật
  — trường hợp sau để phase này; chỉ hỗ trợ `select` native).
- Đặt giá trị bằng **native setter** rồi bắn `input` + `change` (bubbles), để React/Vue thấy
  như người chọn:

  ```js
  const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
  setValue.call(el, next);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  ```

- Đọc lại `el.value` + `el.selectedOptions[0].textContent`. Không khớp → từ chối, và **liệt kê
  các option có thật** trong message (value + label), để lần gọi sau không phải đoán.
- `multiple`: nhận `values: string[]`; không có `multiple` mà đưa mảng > 1 thì từ chối.

### T16.2 — Cho `<select>` hiện option trong snapshot

`walker.js`: với `tag === 'select'`, entry mang thêm

```js
options: [{ value, label, selected, disabled }]   // tối đa 50, kèm optionsTruncated
```

Đây là điều kiện để `page_select` dùng được: agent không thể chọn "Beta" nếu không biết nó tồn tại.
Gate kiểm cả trường hợp select 100 option (cắt còn 50 + cờ).

### T16.3 — Ghi giá trị cho date/time/color/range

`page_type` nhận diện `input.type` ∈ `{date, time, month, week, datetime-local, color, range}`
và chuyển sang đường "set value" thay vì `insertText`:

- chuẩn hoá chuỗi theo loại (`yyyy-mm-dd`, `HH:mm`, `#rrggbb`, số cho range),
- đặt qua native setter,
- bắn `input` + `change`,
- **đọc lại `el.value`** và từ chối nếu rỗng hoặc khác giá trị mong đợi, kèm `el.validity` và
  `el.min`/`el.max` trong message. Không được trả `ok` khi value rỗng — đó chính là lỗi hiện tại.
- `color` chỉ nhận `#rrggbb`; giá trị khác thì từ chối trước khi đặt.
- `range`: kiểm `min`/`max`/`step`, kẹp về biên và **nói rõ đã kẹp**.

### T16.4 — contenteditable không có role vẫn phải có ref

`walker.js` `roleOf`: `el.isContentEditable === true` và không có role suy ra được → `textbox`.
Không đổi gì với contenteditable đã có role.

## Gate

- `tests/e2e/select.spec.mjs` — select 3 option: `page_select` bằng label đổi được value và
  trang nhận `change`; option hiện trong snapshot; chọn nhãn không tồn tại → từ chối kèm danh
  sách option; select `multiple` nhận mảng; `index` chọn đúng.
- `tests/e2e/date-field.spec.mjs` — `page_type` vào `date` đặt được `2026-12-25` và trang nhận
  `input`; chuỗi sai định dạng → từ chối; `time` và `color` cùng đường; `range` bị kẹp và báo.
- `tests/e2e/rich-text.spec.mjs` — `div contenteditable` không role có ref và gõ được;
  `document.querySelector('[contenteditable]')` nhận đúng text.

Ba gate phải chứng minh được là **fail trước khi sửa** (chạy trên HEAD cũ, ghi lại output).

## Rủi ro đã biết

- `change` tổng hợp là untrusted event. Với `<select>` và date input, framework hiện đại đọc
  `el.value` sau `change` nên chấp nhận; site nào kiểm `isTrusted` sẽ từ chối, và khi đó message
  phải nói rõ "trang từ chối giá trị" thay vì báo thành công. Ghi lại trong code.
- `input[type=file]` không đi qua phase này (đã có `page_upload`).

## Kết quả thi hành (2026-12-13)

Gate đỏ trước khi sửa, đúng như dự đoán từ probe:

```
G-Select   not ok — 'the select carries its options'
G-DateField not ok — page_type trả ok và value rỗng
G-RichText not ok — 'saw ["labelled"]' (bare contenteditable vắng mặt)
```

Sau khi sửa: cả ba xanh, unit 79/79, và 7 gate cũ liên quan (focus, sensitive, upload) vẫn xanh.

### Bốn điều đo được trong lúc làm, khác dự đoán ban đầu

1. **`input[type=date]` ngoài min/max không bị xoá — nó bị giữ và đánh dấu invalid.**
   Phase này giả định platform sanitise về `""`. Đo thật: value `2030-01-01` vẫn nằm đó,
   `validity.valid === false`. Nên phép so `value !== wanted` không bắt được; phải kiểm
   `validity.valid` riêng. Gate bắt được điều này ("Missing expected rejection").
2. **`isContentEditable` đúng là `false` trên chip `contenteditable="false"`**, nhưng chip
   **không** có row riêng: `#mixed` (editor cha) nói thay cho cả subtree, nên row mang tên
   "@mention" chính là editor. Assertion đầu tiên của tôi sai, không phải sản phẩm.
3. **`select` một giá trị nhận `values: [...]` bằng cách chọn lần lượt** — mỗi lần đều thành
   công, và kết quả chỉ còn giá trị cuối. Trông y như thành công. Giờ bị từ chối tường minh;
   chỉ `multiple` mới nhận mảng.
4. **Nhãn trùng nhau là chuyện thật**: `<option value="dup">Same label</option>` hai lần. Chọn
   theo nhãn khi đó bị từ chối kèm gợi ý dùng `value` hoặc `index`, thay vì lặng lẽ lấy cái đầu.

### Ghi chú về `change` tổng hợp

`el.dispatchEvent(new Event('change'))` là untrusted. Với `<select>`, date và range, trang test
thật nhận được và đọc đúng giá trị. Site nào kiểm `event.isTrusted` sẽ bỏ qua; khi đó kết quả
vẫn đúng vì tool đọc lại `el.value` **sau** khi bắn, và `value` là thứ framework đọc. Nếu trang
vẫn không cập nhật state của nó thì đó là giới hạn đã biết, không phải điều tool này hứa.
