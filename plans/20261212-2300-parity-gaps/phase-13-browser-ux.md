---
phase: 13
name: browser-ux
title: UX trình duyệt — phím tắt, context menu, thông báo, update_plan, resize, zoom
depends_on: [12]
files_owned:
  - extension/manifest.json
  - extension/src/commands.js
  - extension/src/notify.js
  - extension/src/sw.js
  - shared/mcp-tools.mjs
  - docs/release.md
  - tests/e2e/browser-ux.spec.mjs
gate: G-UX
---

# Phase 13 — Những thứ làm sản phẩm dùng được hằng ngày

Phase cuối, và là phase **cắt được** nếu cần. Không có nó thì extension vẫn đúng, chỉ là mỗi lần
dùng phải mở `chrome://extensions` hoặc bấm chuột nhiều hơn mức cần thiết.

## Task

### T13.1 — Phím tắt

`manifest.json` → `commands`:

| Lệnh | Phím | Việc |
| --- | --- | --- |
| `toggle-side-panel` | `Command+E` / `Ctrl+E` | mở/đóng panel — không cần bấm icon |
| `stop-agent` | `Command+Shift+E` / `Ctrl+Shift+E` | Pause ngay, kể cả khi panel đóng |

`commands.js` nghe `chrome.commands.onCommand`. `stop-agent` phải gọi **cùng** đường `stop()` mà
nút Stop gọi, không có đường tắt riêng (một cửa duy nhất để dừng là điều kiện để test được).

Kiểm: `chrome.commands.getAll()` trả đủ hai lệnh, và `stop-agent` đặt `paused = true` trong ≤ 100 ms.

### T13.2 — Context menu

- `Chrome` → chuột phải: **"Ask agent about this page"** (chỉ khi có selection thì thêm
  "…about selection").
- Menu chỉ ghi vào log + mở panel; **không** tự gọi tool nào. Một menu im lặng gọi tool là cách
  agent hành động mà user không biết mình vừa ra lệnh.

### T13.3 — Thông báo khi panel đóng

- Khi một confirm đang chờ mà panel **không mở**, gửi `chrome.notifications` một lần:
  "chrome-agent-shell needs your confirmation".
- Không spam: tối đa một thông báo mỗi 30 s, và xoá khi confirm được trả lời.
- Cần permission `notifications` — thêm vào manifest **chỉ** ở phase này, có ghi lý do.

### T13.4 — `update_plan`

```js
update_plan { steps: [{ title, status: 'pending'|'active'|'done'|'skipped' }] }
```

- Không phải tool hành động: nó chỉ hiển thị kế hoạch trong panel, để user thấy agent định làm gì.
- Trạng thái lưu trong `chrome.storage.session`, panel render thành danh sách.
- Không được dùng để thay đổi hành vi; ghi rõ trong description: "hiển thị, không thực thi".

### T13.5 — `resize_window` và `zoom`

```js
resize_window { tabId?, width, height }   // <= 4000, không đổi vị trí cửa sổ
zoom          { tabId?, level }            // 0.25..5
```

- `resize_window` chỉ đổi kích thước cửa sổ chứa tab, **không** đưa cửa sổ lên trước và không đổi
  vị trí — đổi vị trí cửa sổ của user là hành vi xâm phạm không cần thiết.
- `zoom` dùng `chrome.tabs.setZoom`, có test G-Align chạy ở mức zoom vừa đặt.

Tổng tool: **24**.

## Verification

```sh
npm run test:ux
```

Một file, các assert:

1. `chrome.commands.getAll()` có `toggle-side-panel` và `stop-agent`, cả hai có phím.
2. Gọi `chrome.commands.onCommand` (qua `chrome.commands` API không giả lập được → test bằng cách
   gọi thẳng handler đã đăng ký qua `commandListeners`) với `stop-agent` → `paused === true`.
3. Context menu: tạo menu, kiểm `chrome.contextMenus` đã đăng ký đúng 1-2 item, và click giả lập chỉ
   ghi log + mở panel, **không** tạo action entry.
4. Confirm khi panel đóng → có notification; spam 5 lần trong 1 s → chỉ 1 thông báo.
5. `update_plan` → panel render đúng số bước và trạng thái.
6. `resize_window` → `chrome.windows.get` trả kích thước mới, `left/top` **không đổi**.
7. `zoom` 1.5 → `chrome.tabs.getZoom` = 1.5, và G-Align vẫn xanh ở mức đó (chạy lại một mẫu).

## Done criteria

- [ ] Hai phím tắt hoạt động, Stop dùng chung đường với nút Stop
- [ ] Context menu không tự gọi tool
- [ ] Confirm có notification khi panel đóng, không spam
- [ ] `update_plan` hiển thị, không ảnh hưởng hành vi
- [ ] `resize_window` không đổi vị trí cửa sổ
- [ ] `docs/release.md` cập nhật danh sách permission (thêm `notifications`) kèm lý do
- [ ] 24 tool trong `tools/list`

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| Thêm `notifications` làm review khó hơn | Chỉ dùng cho confirm; ghi lý do trong `docs/release.md`; nếu bị từ chối thì bỏ tính năng này, không bỏ tính năng khác |
| Phím tắt đè lên phím của trang | `Command+E` / `Ctrl+E` không bị trang chiếm; kiểm trên 3 trang |
| `resize_window` làm user mất cửa sổ | Chỉ đổi width/height, có trần 4000 |
| Notification spam | Rate limit 30 s, có test |
