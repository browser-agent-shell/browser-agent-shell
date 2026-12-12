---
phase: 12
name: pointer-batch
title: Điều khiển chi tiết — batch, mouse_down/up, hover, hold_key, cursor_position
depends_on: [10, 11]
blocks: [13]
files_owned:
  - extension/src/input.js
  - extension/src/sw.js
  - shared/mcp-tools.mjs
  - daemon/mcp/server.mjs
  - tests/e2e/batch.spec.mjs
  - tests/e2e/pointer.spec.mjs
gate: G-Batch, G-Pointer
---

# Phase 12 — Điều khiển ở mức thấp hơn

Hiện mỗi thao tác là một tool call, và mọi cú bấm đều là "bấm rồi nhả ngay". Ba thứ thiếu:

1. **`batch`** — 10 click = 10 round-trip MCP + 10 lần kiểm lease. Chậm và nhiều cửa sổ race.
2. **`mouse_down` / `mouse_up` tách rời** — kéo-thả qua nhiều lệnh, giữ chuột khi cần.
3. **`mouse_move` (hover)** — mở menu, xem tooltip, kích hoạt hover state.

Cộng thêm `hold_key` (giữ phím) và `cursor_position` (hỏi con trỏ đang ở đâu).

## Task

### T12.1 — `batch`

```js
page_batch { tabId?, actions: [{ tool, args }], stopOnError?, maxActions? }
```

Quy tắc bắt buộc — mỗi cái là một cách hỏng thật:

1. **Chỉ nhận action tool**, không nhận `page_snapshot` / `page_screenshot` / `tabs_*`. Batch là để
   dispatch, không phải để đọc; trộn vào thì kết quả trả về phình ra và không ai parse nổi.
2. **Kiểm lease giữa mỗi bước.** User chạm vào là dừng ngay, trả `{ aborted: true, at: index }`.
3. **Chặn submit trong batch.** Nếu một bước là click submit-shaped, cả batch phải xin confirm
   **một lần** trước khi chạy, và nói rõ bước nào. Không im lặng submit hàng loạt.
4. **Giới hạn 50 action**, và tổng thời gian 30 s. Quá thì dừng và trả phần đã làm.
5. Kết quả: `{ ok, results: [{ index, ok, code? }], aborted, ms }` — không trả toàn bộ payload của
   từng bước.
6. Overlay hiện tooltip `Batch 3/10` để user biết đang chạy hàng loạt.

### T12.2 — Pointer nguyên thuỷ

```js
page_mouse_down { tabId?, ref? | x,y, button?, modifiers? }
page_mouse_up   { tabId?, ref? | x,y, button?, modifiers? }
page_mouse_move { tabId?, ref? | x,y, steps?, durationMs? }
```

- `mouse_down` đặt overlay `pressed`, `holding: true` và **giữ** trạng thái đó tới `mouse_up`; nếu
  tool call tiếp theo không phải `mouse_up`/`page_drag`, worker phải tự nhả và ghi log
  (`orphan-press`) — không bao giờ để chuột bị giữ vô chủ.
- `mouse_move` với `steps` phát nhiều `mouseMoved` (dùng cho hover menu cần nhiều bước), dùng chế
  độ `immediate` cho con trỏ vì đó là chuyển động liên tục.
- Cả ba đều phải qua `withAction` như các action khác.

### T12.3 — `hold_key` và `cursor_position`

```js
page_hold_key { tabId?, key, durationMs (<= 5000), modifiers?, ref? | x,y }
page_cursor_position { tabId? }
```

- `hold_key`: `rawKeyDown` → chờ → `keyUp`, có trần 5 s, luôn `keyUp` trong `finally`.
- `cursor_position`: trả `{ x, y }` con trỏ overlay đang ở (từ `overlay.probe`), để agent biết nó
  đang ở đâu mà không phải đoán. Trả cả `mode` (`glide`/`immediate`).

### T12.4 — Schema

Tổng tool sau phase: **21**. Tất cả giữ `additionalProperties: false`, `ACT` cho pointer/batch,
`READ` cho `cursor_position`.

## Verification

```sh
npm run test:batch
npm run test:pointer
```

`batch.spec.mjs`:

1. Batch 10 click vào nút → counter của trang = 10, **một** tool call.
2. Batch có bước submit → confirm hiện **một lần**, nêu index; decline → không bước nào chạy.
3. Batch có `page_snapshot` trong danh sách → `BAD_ARGS`, không chạy gì.
4. Người di chuột giữa batch → `aborted: true`, `at` đúng index, các bước sau không chạy.
5. Batch 60 action → bị cắt ở 50, `truncated: true`.
6. Overlay tooltip hiện `Batch n/10` (đọc bằng probe).

`pointer.spec.mjs`:

1. `mouse_down` → trang thấy `pointerdown`; `mouse_up` → `pointerup`; `isTrusted` cả hai.
2. `mouse_down` rồi gọi `page_click` (không phải mouse_up) → worker nhả chuột, log `orphan-press`,
   và trang thấy `pointerup`.
3. `mouse_move` với `steps: 20` → trang thấy ≥ 19 `pointermove`, tất cả `buttons: 0`.
4. Hover menu: menu đóng khi rời chuột, mở khi `mouse_move` vào — assert trạng thái menu.
5. `hold_key` 300 ms → trang thấy `keydown` … `keyup` với khoảng cách ≥ 250 ms.
6. `cursor_position` sau `overlay.move` trả đúng toạ độ (< 0.5 px).

## Done criteria

- [ ] `batch` chỉ nhận action tool, kiểm lease từng bước, chặn submit hàng loạt
- [ ] Không bao giờ để chuột bị giữ vô chủ (`orphan-press` có test)
- [ ] Hover hoạt động và không nhả lease sai
- [ ] `cursor_position` khớp toạ độ đã đặt
- [ ] 21 tool trong `tools/list`

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| Batch dài làm user mất kiểm soát | Kiểm lease từng bước + tooltip tiến độ + trần 50 |
| `mouse_down` rồi quên `mouse_up` | Tự nhả + log `orphan-press`; test riêng |
| `hold_key` giữ phím khi tool bị huỷ | `keyUp` trong `finally` |
| Hover nhiều bước làm lease nhả sai | Toàn bộ trong một `withAction`; test 20 bước |
