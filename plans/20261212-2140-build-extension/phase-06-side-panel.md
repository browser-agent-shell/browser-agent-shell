---
phase: 06
name: side-panel
title: Side panel — trạng thái, log, Pause, Sites
depends_on: [03, 05]
blocks: [08]
parallel_with: [07]
files_owned:
  - extension/src/panel.html
  - extension/src/panel.css
  - extension/src/panel.js
  - tests/e2e/panel.spec.mjs
gate: Panel phản ánh đúng state, Pause dừng được trong ≤ 100 ms
---

# Phase 06 — Side panel

## Mục tiêu

User mở một lần là biết: agent đang làm gì, nó đã làm gì, và dừng bằng cách nào.

## Nguyên tắc thiết kế

Panel **không phải** chat. Chat là nơi user ra lệnh; panel là nơi user **giám sát**. Trộn hai thứ làm
user không biết dòng nào là lệnh của mình, dòng nào là hành động của máy.

## Task

### T06.1 — Bố cục

```
┌─────────────────────────────────────────────┐
│ ● Agent is controlling       [Pause] [Stop] │  ← trạng thái lấy từ overlay state
├─────────────────────────────────────────────┤
│ Target: Canva › Templates   (group "Agent") │  ← khớp với tab đang là target
├─────────────────────────────────────────────┤
│ Recent actions                              │
│  ✔ read page       canva.com        21:31   │
│  ✔ click "Templates"                21:31   │
│  ✖ screenshot      canva.com   refused      │
│  ⏸ paused by you   pointermove      21:32   │
├─────────────────────────────────────────────┤
│ Sites                                       │
│  https://canva.com        this session  [X] │
│  https://wikipedia.org    always        [X] │
├─────────────────────────────────────────────┤
│ ⚠ Developer preview — runs in your profile  │
└─────────────────────────────────────────────┘
```

Bắt buộc:
- Dòng "Target" phải nói **tab nào**, không chỉ domain. Lỗi cũ của chromewhale: panel ghi
  `Target: Canva` trong khi Chrome đang hiện tab khác.
- Log ghi cả `refused` và `paused by you` — không chỉ thành công.
- Trạng thái panel và trạng thái overlay **cùng một nguồn** (`chrome.storage.session`), không mỗi
  bên tự suy.

### T06.2 — Pause

Pause phải:
1. Set `paused = true` trong storage (nguồn sự thật duy nhất).
2. Gửi message cho mọi content script → overlay đổi `Paused`.
3. Service worker từ chối mọi tool call ngay, không chờ dispatch hiện tại xong.
4. Trả lỗi chuẩn cho agent: `{ ok: false, reason: 'paused' }`.

Mục tiêu: từ click Pause tới lần dispatch cuối cùng ≤ 100 ms.

### T06.3 — Sites

- Liệt kê origin đã grant, kèm scope (`this session` / `always`).
- `Forget` gọi `chrome.permissions.remove({origins})` và xoá record.
- Hiển thị rõ: grant này là **host permission của Chrome**, không phải của extension.

### T06.4 — Không có chat

Nếu cần chat trong panel, dùng runtime riêng (`codewhale app-server --http`) và **để nó ở khu vực
tách biệt**, có nhãn rõ. Không trộn với log hành động.

## Verification

```sh
npm run test:e2e -- panel
```

Pass khi:
- Panel mở, đọc được state từ storage, hiển thị đúng target tab
- Click Pause → trong ≤ 100 ms, tool call kế tiếp trả `paused`
- Overlay đổi nhãn `Paused` cùng lúc
- Log có đủ 4 loại: ok / refused / aborted / error
- Bấm Forget → origin biến mất khỏi list và `chrome.permissions.contains` trả false

## Done criteria

- [ ] Panel và overlay không bao giờ lệch trạng thái (test 20 lần chuyển trạng thái liên tiếp)
- [ ] Pause ≤ 100 ms
- [ ] Target hiển thị đúng tab, không chỉ domain
- [ ] Log có cả thất bại
- [ ] Không có ô chat trộn trong luồng giám sát

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| Panel và overlay lệch state | Một nguồn duy nhất; test chuyển trạng thái nhanh |
| Panel giữ SW thức → tốn pin | Panel chỉ subscribe storage, không poll |
| User tưởng Pause là thoát | Nhãn rõ: `Paused (agent still connected)` |
