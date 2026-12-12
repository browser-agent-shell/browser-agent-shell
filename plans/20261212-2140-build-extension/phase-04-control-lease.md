---
phase: 04
name: control-lease
title: Control lease — agent và user không cùng lái một tab
depends_on: [01, 03]
blocks: [08]
parallel_with: [05]
files_owned:
  - extension/src/lease.js
  - extension/src/lease-detector.js
  - tests/e2e/lease.spec.mjs
gate: G-Lease
---

# Phase 04 — Control lease

## Mục tiêu

Khi user chạm vào tab, agent dừng ngay và nói rõ nó đã dừng. Khi user rời tay, agent xin lại quyền.

## Bug B2 — số đo

```
90 move do CDP phát ra       → buttons: 1  cả 90
10 move do chuột OS thật     → buttons: 0  cả 10
harness vẽ cả hai            → 100 segment, nét bị bẻ thành chùm toả
```

Ảnh: `docs/proof-two-cursors.png`.

Kết luận quan trọng: **`isTrusted` không phân biệt được agent với người** — CDP tạo
`isTrusted: true` giống hệt. Nên lease không thể dựa vào thuộc tính sự kiện.

## Phạm vi

Có:
- Detector nhận biết input người trong content script.
- Lease state machine ở service worker.
- Ngắt thao tác nhiều bước ở ranh giới an toàn.
- Báo về overlay + panel.

Không có:
- Phân biệt `keydown`/`wheel` của agent vs người — **chưa đo được** (xem §"Chưa biết").

## Task

### T04.1 — Tín hiệu đã kiểm chứng vs giả định

Chỉ dùng tín hiệu đã đo làm xương sống. Ghi rõ cái nào là giả định.

| Tín hiệu | Đã đo? | Dùng làm gì |
| --- | --- | --- |
| `pointermove` có `buttons: 0` trong lúc agent đang giữ `buttons: 1` | ✅ đo | **tín hiệu chính** — nhả lease ngay |
| `pointerdown`/`pointerup` không khớp lần dispatch nào | ✅ đo | nhả lease |
| `wheel` | ❌ chưa đo | dùng **đối chiếu thời gian** (xem T04.2), không dựa thuộc tính |
| `keydown` | ❌ chưa đo | như trên |
| `scroll` là hệ quả của input người | ✅ suy ra được | nhả lease |

### T04.2 — Cờ nội bộ + cửa sổ thời gian

Không thể tin thuộc tính sự kiện, nên dùng **cờ nội bộ**:

```js
// sw.js
let dispatching = false;
async function guarded(fn) {
  dispatching = true;
  const token = ++dispatchToken;
  try { return await fn(); }
  finally {
    // đóng cửa sổ sau một nhịp, đủ để sự kiện do chính mình gây ra đi qua
    setTimeout(() => { if (token === dispatchToken) dispatching = false; }, 50);
  }
}
```

Content script nhận `dispatching` qua message trước mỗi thao tác. Mọi sự kiện đến **ngoài** cửa sổ
`±50 ms` quanh một dispatch → là của người.

Với `keydown`/`wheel` chưa đo được: dùng **cửa sổ thời gian thuần** — nếu sự kiện đến khi
`dispatching === false` thì là của người. Đây là cách đúng ngay cả khi thuộc tính sự kiện không
phân biệt được.

### T04.3 — State machine

```
IDLE ──agent xin──► HELD ──input người──► YIELDING ──nhả xong──► YIELDED
  ▲                   │                                            │
  └───────────────────┴──────── user idle ≥ 600 ms ────────────────┘
```

Quy tắc:
- `HELD → YIELDING`: **không** dispatch thêm. Nếu đang giữa `drag`, phát `mouseReleased` với
  `buttons: 0` ngay, rồi mới chuyển `YIELDED`.
- `YIELDED`: agent **không** được tự xin lại. Chỉ xin khi user idle ≥ 600 ms **và** agent còn việc.
- Mọi lần nhả lease ghi audit: `{ at, reason: 'pointermove-buttons-0' | 'pointerdown' | 'wheel' | … }`.

### T04.4 — Ngắt thao tác nhiều bước

`drag` và `type` là hai thao tác không được cắt giữa đường mà bỏ mặc. Hợp đồng:

```js
export async function drag(tabId, points) {
  for (const p of points) {
    if (!lease.isHeld()) return { aborted: true, at: p, reason: 'lease-lost' };
    await dispatchMove(p);
  }
}
```

Khi `aborted`: overlay đổi nhãn `Paused — you took control`, panel ghi một dòng, tool trả
`{ ok: false, aborted: true }` cho agent — agent **không** được tự retry.

### T04.5 — Test

`tests/e2e/lease.spec.mjs`:

1. Agent bắt đầu `drag` 90 điểm.
2. Giữa đường, dùng `cliclick m:` di chuyển chuột OS 10 lần (như thí nghiệm đã làm).
3. Assert:
   - trong ≤ 120 ms sau move đầu tiên của người, `lease.state === 'YIELDED'`
   - số điểm còn dispatch sau đó = 0
   - canvas **không** có segment nào từ toạ độ chuột người
   - log có `aborted: true`
4. Idle 600 ms → agent xin lại được, `state === 'HELD'`.

## Verification

```sh
npm run test:lease
```

Pass khi cả 4 assert ở T04.5 xanh, và **không** có segment ngoại lai nào trên canvas.

## Done criteria

- [ ] Input người → agent dừng ≤ 120 ms
- [ ] Không có segment ngoại lai khi user di chuột giữa lúc kéo
- [ ] Nhả chuột sạch: `buttons: 0` được phát trước khi `YIELDED`
- [ ] Agent không tự retry sau `aborted`
- [ ] Overlay hiện `Paused — you took control`
- [ ] Ghi rõ trong code chỗ nào dựa vào **giả định** (`keydown`/`wheel`)

## Chưa biết — phải đóng ở phase 08

`keydown` và `wheel` của agent và của người có phân biệt được bằng thuộc tính sự kiện không?
Đã thử hai lần bằng `cliclick`, cả hai đều 0 event vào trang (nghi thiếu quyền Accessibility cho
tổng hợp phím; chuột thì vẫn chạy). Cần test tay: người thật bấm phím trong lúc page log, so với
`Input.dispatchKeyEvent`.

Cho tới khi đóng được, lease **không** được dựa vào thuộc tính của hai loại sự kiện này.

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| Cửa sổ 50 ms quá ngắn → sự kiện của chính agent bị nhận nhầm là của người | Test 1000 dispatch liên tiếp, assert 0 lần nhả lease sai |
| Cửa sổ quá dài → bỏ lỡ input người | Trần 50 ms; nếu test thấy trễ > 120 ms thì hạ xuống 30 ms |
| User chỉ hover (không bấm) | Vẫn nhả lease — hover đóng menu, đổi tooltip, làm hỏng thao tác |
| Agent đang đọc (không dispatch) | Lease vẫn giữ; input người chỉ đổi trạng thái, không ngắt snapshot đang chạy |
