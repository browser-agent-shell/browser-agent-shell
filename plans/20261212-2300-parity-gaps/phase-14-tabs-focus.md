---
phase: 14
name: tabs-focus
title: tabs_focus — đưa một tab ra trước khi người dùng yêu cầu xem
depends_on: [13]
files_owned:
  - shared/mcp-tools.mjs
  - extension/src/sw.js
  - extension/src/bridge-client.mjs
  - README.md
  - docs/stable-verification.md
  - tests/unit/tools-schema.test.mjs
gate: G-Focus (mở rộng)
---

# Phase 14 — `tabs_focus`

## Vấn đề (đo được, không phải phỏng đoán)

Agent làm việc trên tab nền là đúng và đã có gate: `Emulation.setFocusEmulationEnabled`
(`extension/src/sw.js`, trong `action()`) giữ đường input sống khi tab ở nền, và
`tests/e2e/focus.spec.mjs` khẳng định hai điều — chữ tới được trang nền, **và tab trước mặt
không đổi**.

Nhưng không có chiều ngược lại. Trước phase này:

```sh
grep -rn "chrome.tabs.update" extension/src/     # chỉ một dòng: { url }
grep -rn "active: true" extension/src/*.js       # không có
```

`tabsSelect` (`extension/src/sw.js`) chỉ set target rồi attach debugger — nó **không** activate.
Nên khi người dùng nói "làm ở tab Canva đi, cho tôi xem", agent chỉ có một đường vòng: `tabs_create`
cùng URL với `active: true`. Đường vòng đó sinh tab trùng, reload lại trang, và **mất state tạm
trong trang** — draft chưa gửi, thay đổi chưa lưu trong editor. Với một editor như Canva thì đó
không phải là "cho xem", mà là "làm lại từ đầu".

## Task

### T14.1 — Tool `tabs_focus`

- Schema trong `shared/mcp-tools.mjs`: `group: 'manage'`, `annotations: ACT`, chỉ một tham số
  `tabId` bắt buộc. Không có `mode`, không có cờ nào khác.
- `extension/src/sw.js` → `tabsFocus()`: `chrome.tabs.update(id, { active: true })` rồi
  `chrome.windows.update(windowId, { focused: true })`. Bước thứ hai là bắt buộc: activate một tab
  trong cửa sổ đang nằm sau cửa sổ khác thì người dùng không thấy gì, và "cho tôi xem" thành lời nói dối.
- Trả về `{ tabId, active, windowId, url, title }` **đọc lại sau khi activate**, không phải giá trị
  mong đợi — cùng nguyên tắc với `page_scroll` (báo cái đo được, không báo cái định làm).
- Đi qua `action()` như mọi action khác: bị chặn khi pause, và **đòi grant của origin**. Agent chỉ
  được đưa ra trước một tab nó được phép làm việc, không phải tab bất kỳ của người dùng.
  `needsAttach: false`: focus không phải là tác động lên trang, attach sẽ bật dialog + console capture
  trên tab mà agent có thể không bao giờ chạm tới.
- Map trong `extension/src/bridge-client.mjs`: `tabs_focus: 'tabsFocus'`.

### T14.2 — Không phá G-Focus

G-Focus cấm **tác dụng phụ**: không tool nào được đổi tab trước mặt như hệ quả của việc khác.
Phase này không nới điều đó. Activation chỉ xảy ra khi một lời gọi **nêu tên** tool này và **nêu tên**
tab. Test cũ vẫn phải xanh nguyên: `page_type` trên tab nền vẫn không được kéo tab ra trước.

### T14.3 — Gate

- `tests/unit/tools-schema.test.mjs`: `tabs_focus` nằm trong danh sách "beyond phase 05" (đây là chỗ
  plan này tự khai báo tool mới), tổng 27.
- `tests/e2e/*`: hành vi activate kiểm được bằng `chrome.tabs.query({active:true})` sau lời gọi —
  cùng cách `focus.spec.mjs` đang kiểm chiều ngược lại.

## Ghi chú thiết kế

Vì sao không expose `tabs_select` thay vì thêm tool mới: `tabs_select` là **chọn target** — một khái
niệm của agent, không phải hành động người dùng nhìn thấy. Gộp "chọn target" với "đưa ra trước" vào
một tool sẽ khiến mỗi lần agent đổi target là một lần có thể cướp màn hình, đúng thứ G-Focus cấm.
Hai ý định khác nhau thì hai tool khác nhau.
