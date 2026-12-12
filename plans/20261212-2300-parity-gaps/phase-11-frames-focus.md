---
phase: 11
name: frames-focus
title: Iframe + focus — overlay và lease trong mọi frame, input trên tab nền
depends_on: [09]
blocks: [12]
parallel_with: [10]
files_owned:
  - extension/manifest.json
  - extension/src/overlay.js
  - extension/src/frame-coords.js
  - extension/src/lease.js
  - extension/src/sw.js
  - tests/e2e/iframe.spec.mjs
  - tests/e2e/focus.spec.mjs
gate: G-Frame, G-Focus
---

# Phase 11 — Iframe và focus

Hai lỗ hổng cùng một vùng: **iframe là nơi agent mù nhất**. Overlay chỉ tồn tại ở top frame, nên
khi agent bấm vào trong iframe thì không có con trỏ, và lease detector không nghe được input của
user trong frame đó. Cùng lúc, `Emulation.setFocusEmulationEnabled` còn thiếu nên input trên tab nền
có thể bị trang bỏ qua.

## Hiện trạng (đo được)

```sh
node -e "console.log(JSON.parse(require('fs').readFileSync('extension/manifest.json')).content_scripts)"
# [{ matches:['<all_urls>'], js:['src/overlay.js'], run_at:'document_idle', all_frames:false }]
```

`all_frames: false` ⇒ overlay + lease detector **không có** trong iframe.

## Task

### T11.1 — Overlay trong mọi frame

1. `manifest.json`: `all_frames: true`, `run_at: 'document_start'` để overlay có mặt trước khi
   trang vẽ xong. Giữ `match_about_blank: true` (iframe `about:blank` cũng cần).
2. Overlay phải biết nó **không phải** top frame: đọc `window.top === window` và chỉ vẽ khung +
   badge ở top frame. Ở frame con chỉ vẽ **con trỏ + tooltip**, vì khung ở mỗi iframe sẽ thành một
   lưới ô vuông trên trang.
3. Toạ độ: `Input.dispatchMouseEvent` nhận toạ độ **viewport của top frame**. Trong iframe,
   `getBoundingClientRect()` là toạ độ **trong frame**. Vì vậy:
   - `walker.resolveRef` trả thêm `frameOffset: { x, y }` = offset của frame so với top
     (`getBoundingClientRect` của chính `window.frameElement`, cộng dồn qua các frame cha);
   - service worker cộng offset trước khi dispatch và trước khi lái con trỏ ở top frame.
4. `frame-coords.js` giữ toàn bộ phép cộng này ở **một chỗ**, có test riêng cho iframe lồng nhau.

Bẫy đã biết trong plan cũ (README §7.3.4): nếu overlay ở top frame dùng toạ độ trong frame thì con
trỏ lệch đúng bằng offset — tệ hơn là không có con trỏ. Đây là lý do phép cộng phải nằm một chỗ.

### T11.2 — Lease nghe được input trong iframe

Content script chạy trong mọi frame nên detector cũng vậy. Nhưng:

- Sự kiện trong iframe **không bubble** ra top frame (khác origin), nên top frame không biết.
- Mỗi frame gửi `human-input` về worker y như top frame; worker không phân biệt nguồn —
  input của người ở bất kỳ frame nào cũng phải nhả lease.
- Thêm `frameId` vào log để chẩn đoán.

### T11.3 — Focus emulation

- Bật `Emulation.setFocusEmulationEnabled({ enabled: true })` sau khi attach, tắt khi detach.
- Lý do: tab nền có `document.hasFocus() === false`; nhiều site bỏ qua key event khi mất focus, nên
  `page_type` "chạy thành công" mà trang không nhận gì.
- Ghi rõ trong docstring: đây là để input tới được trang, **không** phải để đánh lừa trang về việc
  tab đang hiện.

## Verification

```sh
npm run test:iframe
npm run test:focus
```

`iframe.spec.mjs`:

1. Trang có iframe cùng origin, trong iframe một nút. Snapshot thấy nút (đã có từ trước).
2. `page_click` theo ref **trong iframe** → nút nhận click **và** con trỏ overlay nằm đúng trên nút
   đó ở toạ độ top frame (đo bằng probe ở top frame, sai số < 0.5 px).
3. Iframe lồng 2 cấp, nút ở cấp 2 → toạ độ vẫn đúng.
4. Người di chuột **trong iframe** khi agent đang kéo → lease YIELDED ≤ 120 ms.
5. Khung + badge chỉ có **một** trên trang, ở top frame (không có lưới ô vuông).

`focus.spec.mjs`:

1. Mở tab thứ hai, để tab có agent ở **nền**.
2. `page_type` vào input → giá trị xuất hiện đúng.
3. Assert `document.hasFocus()` là `true` trong lúc action (nhờ emulation), và tab của user vẫn ở
   foreground (`chrome.tabs.query({active:true})` không đổi tab).

## Done criteria

- [ ] Overlay có mặt trong mọi frame, nhưng khung/badge chỉ ở top frame
- [ ] Click trong iframe: đúng element, con trỏ đúng chỗ (< 0.5 px)
- [ ] Input của người trong iframe nhả lease
- [ ] `page_type` trên tab nền hoạt động, không đổi tab foreground của user
- [ ] `all_frames: true` trong manifest, có test khẳng định
- [ ] `docs/security-model.md` §"Known gaps" cập nhật: iframe giờ đã thấy được, grant vẫn theo origin

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| `all_frames: true` làm overlay chạy 2 lần ở iframe `about:blank` | `match_about_blank: true` + guard `window.__agentShellOverlay` đã có |
| Toạ độ iframe lồng nhau cộng sai | `frame-coords.js` là nơi duy nhất làm phép cộng, có unit test thuần với offset giả |
| Content script ở frame chéo origin không đọc được `frameElement` | `window.frameElement` là `null` với cross-origin; khi đó dùng offset do worker tính từ `Page.getFrameTree` |
| Focus emulation làm site tưởng tab đang hiện | Chỉ bật trong lúc action, tắt sau; không bật thường trực |
