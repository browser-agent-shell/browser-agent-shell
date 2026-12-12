---
phase: 03
name: overlay-cursor
title: Overlay whale blue + agent cursor (sửa bug B1 lệch 2 px)
depends_on: [01]
blocks: [04, 06]
parallel_with: []
files_owned:
  - extension/src/overlay.js
  - extension/src/overlay.css
  - tests/e2e/overlay-align.spec.mjs
  - tests/e2e/click-through.spec.mjs
  - tests/e2e/cursor-lag.spec.mjs
gate: G-Align, G-Click, G-Lag, G-Isolation
---

# Phase 03 — Overlay + agent cursor

## Mục tiêu

User nhìn thấy agent đang làm gì, ở đâu, và chạm vào phần tử nào — với **sai số đo được** chứ không
phải "trông có vẻ đúng".

Phase này sửa bug B1 đã đo được. Đây là bug nhìn thấy rõ nhất mà test cũ không bắt, vì test cũ so
sánh *toạ độ dispatch* với *toạ độ dispatch*, không bao giờ so với **hộp thật của phần tử đã render**.

## Bug B1 — số đo

```
target (650, 520)  →  ring center (652, 522)     dx +2, dy +2
ring bounding box  →  38 × 38   (khai báo 34 × 34)
```

Nguyên nhân: `border: 2px` với `box-sizing: content-box` (mặc định) làm hộp thật rộng thêm 4 px,
nhưng `margin: -17px` vẫn căn theo 34 px khai báo.

## Task

### T03.1 — Sửa B1

Ba thay đổi, phải làm cả ba:

```css
/* 1. mọi phần tử overlay: border nằm trong width khai báo */
:host, .frame, .badge, .cursor, .ring, .trail { box-sizing: border-box; }

/* 2. căn tâm bằng translate, không bằng margin âm */
.ring {
  width: 34px; height: 34px;
  margin: 0;
  transform: translate3d(var(--x), var(--y), 0) translate(-50%, -50%);
}

/* 3. con trỏ: tách "điểm chạm" khỏi "hộp bao" */
.cursor {
  width: 22px; height: 22px;
  margin: 0;
  transform: translate3d(var(--x), var(--y), 0);   /* gốc = đúng điểm chạm */
}
```

`--x` / `--y` là CSS custom property, gán bằng `style.setProperty`. Dùng biến để `transform` không
bị string-build mỗi frame.

Ghi chú về con trỏ: mũi tên có **đầu nhọn** tại `(0,0)` của phần tử, thân toả xuống phải. Đây là
đúng ngữ nghĩa con trỏ chuột — nhưng chính vì vậy khối lượng thị giác nằm lệch tâm vòng tròn, dễ
đọc thành "vòng tròn bị lệch". Thêm một **chấm 3 px** tại đúng tâm vòng tròn để mắt có mốc thật.

### T03.2 — Assertion tự động cho B1

`tests/e2e/overlay-align.spec.mjs`:

```js
for (const [x, y] of [[100,100],[400,300],[650,520],[17,41],[1200,700]]) {
  await setCursor(x, y);
  const m = await measureOverlay(page);
  assert(Math.abs(m.ringCenter.x - x) < 0.5, `ring dx ${m.ringCenter.x - x}`);
  assert(Math.abs(m.ringCenter.y - y) < 0.5, `ring dy ${m.ringCenter.y - y}`);
  assert(Math.abs(m.dotCenter.x - x) < 0.5);
  assert(Math.abs(m.dotCenter.y - y) < 0.5);
}
```

Chạy lại toàn bộ ở **3 mức zoom** (100%, 110%, 150%) vì zoom trang làm `getBoundingClientRect` đổi
đơn vị — đây là chỗ nữa dễ lệch.

### T03.3 — Overlay: ba lớp + 7 trạng thái

Theo `README.md` §7.3. Palette whale blue `#0C5C8C`, `#063654`, `#B45309`, `#6B7280`, `#B91C1C`.
Nhãn tiếng Anh, cố định:

| Trạng thái | Nhãn |
| --- | --- |
| chạy | `Agent is controlling this tab` |
| chờ grant | `Waiting for your permission — <host>` |
| chờ confirm | `Waiting for you to confirm send` |
| pause | `Paused` |
| mất kết nối | `Agent disconnected` |

`<host>` phải escape; chỉ lấy hostname từ origin đã grant.

### T03.4 — Cách ly

```js
host.style.pointerEvents = 'none';
host.setAttribute('aria-hidden', 'true');
const root = host.attachShadow({ mode: 'closed' });
```

Bốn lớp: isolated world, closed shadow root, `pointer-events: none` trên host **và** con,
`all: initial` + `z-index: 2147483647`.

### T03.5 — Hai chế độ con trỏ

Từ số đo `docs/cursor-flex-test.md`:

| Ngữ cảnh | Chế độ |
| --- | --- |
| di chuyển giữa hai mục tiêu xa | `glide` (ease 0.42/frame, trần 220 ms) |
| đang trong một nét kéo | `immediate` |
| click đơn | `glide` rồi giữ 120 ms trước khi nhấn |

API nội bộ: `setMode('glide'|'immediate')`. **Model không được gọi API này** — phase 05 chặn ở tầng
tool schema; phase 03 chỉ đảm bảo nó tồn tại.

### T03.6 — Lái overlay bằng message, không bằng evaluate

Content script ở isolated world. Dùng `chrome.tabs.sendMessage(tabId, { type: 'agent-cursor', x, y,
mode, pressed, label })`. Trả lời kèm state để caller **verify được**, không fire-and-forget.
(Ghi chú: đây là bẫy đã gặp — `Runtime.evaluate` im lặng không chạy.)

### T03.7 — Trường hợp biên

| Tình huống | Xử lý |
| --- | --- |
| Fullscreen | append overlay vào `document.fullscreenElement`, không phải `documentElement` |
| iframe | overlay chỉ ở top frame; toạ độ cộng offset frame trước khi dispatch |
| SPA gỡ overlay | `MutationObserver` trên `documentElement`, chèn lại |
| Tab ẩn | dừng rAF, đặt vị trí cuối khi quay lại |
| `prefers-reduced-motion` | tắt glide, chỉ fade |
| Nhiều tab | overlay chỉ ở tab là target |

## Verification

```sh
npm run test:overlay-align     # G-Align
npm run test:click-through     # G-Click
npm run test:cursor-lag        # G-Lag
npm run test:shadow            # G-Isolation
```

Pass khi:
- G-Align: `|ringCenter − target| < 0.5 px` và `|dotCenter − target| < 0.5 px`, 5 mẫu × 3 mức zoom
- G-Click: counter trang tăng đúng 1 mỗi click, kể cả khi con trỏ nằm trên nút
- G-Lag: immediate ≤ 0.5 px; glide p95 ≤ 30 px; 0 dropped frame
- G-Isolation: `host.shadowRoot === null` từ page; page không đổi được style overlay

## Done criteria

- [ ] B1 có test tái hiện: nếu bỏ `box-sizing`, G-Align fail với `dx ≈ +2`
- [ ] G-Align xanh ở 100%, 110%, 150% zoom
- [ ] Chấm tâm 3 px khớp tuyệt đối với điểm dispatch
- [ ] Không drop frame nào ở 120 Hz trong 1000 điểm
- [ ] Fullscreen và iframe có test (không chỉ code)
- [ ] Không còn `margin: -17px` hay margin âm nào trong overlay

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| Zoom trang làm lệch | G-Align chạy 3 mức zoom, bắt buộc |
| `translate(-50%,-50%)` cộng với `translate3d` sai thứ tự | Thứ tự cố định: `translate3d` trước, `translate(-50%,-50%)` sau |
| DPR 2x gây nhầm đơn vị | CDP và CSS cùng CSS pixel; **không** nhân DPR. Ghi comment ngay chỗ dễ nhân |
| Overlay che mất nội dung | Khung chỉ ở viền, badge ở cạnh trên, không phủ vùng đọc |

## Bàn giao

Phase 04 (lease) cần API `setMode` và message channel. Phase 06 (panel) cần state machine này.
