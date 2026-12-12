---
phase: 08
name: harden-stable
title: Hardening trên Chrome stable + đóng gói
depends_on: [00, 01, 02, 03, 04, 05, 06, 07]
blocks: []
parallel_with: []
files_owned:
  - package.json (release scripts)
  - docs/stable-verification.md
  - docs/release.md
  - scripts/build.mjs
gate: G-Stable + toàn bộ G-* trên Chrome stable
---

# Phase 08 — Hardening trên Chrome stable + đóng gói

## Mục tiêu

Chứng minh extension chạy trên **Chrome stable của user**, không chỉ Chrome for Testing. Đây là phase
duy nhất được phép tuyên bố "xong".

## Vì sao phase này không thể gộp

Tất cả số đo tới nay đều trên **Chrome for Testing 151**. Chrome stable của user là **159**. Ba khác
biệt đã biết có thể ảnh hưởng:

| Khác biệt | Ảnh hưởng tiềm năng |
| --- | --- |
| Infobar "being debugged" | Trên For Testing không thấy; trên stable **có thể có** → chi phí UX thật |
| `--load-extension` bị bỏ ở 137+ | Không load unpacked tự động được nữa → phải thủ công |
| `--remote-debugging-port` bị bỏ qua trên profile mặc định (136+) | Harness `test:stable` phải dùng `--user-data-dir` tạm |

Nếu phase này fail, phải quay lại phase liên quan — không được tuyên bố xong với bằng chứng cũ.

## Task

### T08.1 — Chạy toàn bộ gate trên stable

```sh
npm run test:stable
```

Ghi vào `docs/stable-verification.md`: phiên bản Chrome, ngày, kết quả từng gate, và **ảnh chụp**
infobar nếu có.

Đóng câu hỏi còn treo từ phase 04: **`keydown`/`wheel` của agent và người có phân biệt được không.**
Test tay: người thật bấm phím trong lúc page log, so với `Input.dispatchKeyEvent`.

### T08.2 — Infobar

Nếu stable hiện thanh "Chrome is being debugged by an extension":
- Ghi vào `docs/stable-verification.md` kèm ảnh
- Không cố che (không thể)
- Panel nói rõ với user: thanh đó là của Chrome, không phải lỗi
- Đo chiều cao thanh, kiểm tra overlay **không** bị lệch vì nó (toạ độ viewport đổi)

### T08.3 — Zoom và DPR

- 100%, 110%, 125%, 150% zoom → G-Align phải xanh ở tất cả
- Màn hình ngoài (nếu có) ở DPR khác → chạy lại G-Align
- `page_function` phải hoạt động ở cả hai

### T08.4 — Tải và bộ nhớ

Đo trên tab có 2000 element, snapshot 20 lần liên tiếp:
- RSS của service worker không tăng tuyến tính
- Ref store không rò (WeakRef dọn đúng)
- Snapshot ≤ 1500 ms

### T08.5 — Đóng gói

`scripts/build.mjs`:
- Sinh `dist/chrome-agent-shell-<version>.zip`
- Kiểm `manifest.json` hợp lệ
- Không đóng `tests/`, `plans/` vào bundle
- Ghi SHA-256

`docs/release.md`: hai phương án
1. **Unpacked** (khuyến nghị cho bản đầu) — user load một lần, cập nhật bằng cách reload
2. **Web Store** — nêu rõ rủi ro: `debugger` + `<all_urls>` thường bị review gắt; nếu bị từ chối,
   quay về phương án 1 chứ không gỡ quyền

### T08.6 — Gỡ cài đặt sạch

Script gỡ phải:
- Gỡ native messaging host khỏi 4 browser
- Xoá state trong `chrome.storage` (qua trang extension)
- Không để lại process daemon
- Không đụng tab của user

## Verification

```sh
npm run test:stable          # toàn bộ G-*
node scripts/build.mjs
sh scripts/uninstall.sh --dry-run
```

Pass khi:
- Mọi G-* xanh trên Chrome stable, có log kèm phiên bản
- Zip build được, SHA-256 ghi lại
- `uninstall --dry-run` liệt kê đúng những gì sẽ xoá, không có đường dẫn ngoài phạm vi

## Done criteria

Đúng §8 của `plan.md`:
- [ ] Chạy trên Chrome stable, load unpacked một lần
- [ ] Panel + Pause hoạt động
- [ ] Tab group đúng
- [ ] Con trỏ < 0.5 px ở 100% và 150% zoom
- [ ] User chạm chuột → agent dừng ≤ 120 ms
- [ ] Không gõ được password/OTP/thẻ
- [ ] Mọi G-* xanh trên stable
- [ ] `docs/stable-verification.md` là của lần chạy mới, không copy probe cũ

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| Infobar làm lệch toạ độ | Đo lại G-Align sau khi có infobar; offset lấy từ `getBoundingClientRect` nên tự bù |
| `--load-extension` không chạy | Hướng dẫn load unpacked thủ công; harness đọc log thay vì giả định đã load |
| Web Store từ chối | Phát hành unpacked; ghi rõ trong `docs/release.md` |
| Gate xanh trên Testing nhưng đỏ trên stable | Đó là mục đích của phase này — sửa ở phase gốc, không patch tại đây |
