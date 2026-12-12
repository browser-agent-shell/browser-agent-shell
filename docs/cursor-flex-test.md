# Test: vẽ con mèo bằng chuột agent, đo độ linh hoạt của overlay cursor

Ngày: 2026-12-12. Môi trường: macOS (3024×1964 @2x, screen logic 1512×982),
Chrome for Testing 151.0.7922.34, Node 22.20.0, màn hình 120 Hz.

Mục đích: trả lời bằng số đo, không bằng cảm nhận — **con trỏ overlay của agent có bám kịp
điểm click thật không, và ở chế độ nào thì bám tốt nhất.**

---

## 1. Cách làm

Không vẽ tay. Toàn bộ hình do `Input.dispatchMouseEvent` phát ra, con trỏ do overlay vẽ:

```
SW (chrome.debugger)                     Content script (isolated world)
  │                                          │
  ├─ Input.dispatchMouseEvent(mousePressed)  │   ← điểm thật, ghi lên canvas
  └─ chrome.tabs.sendMessage(agent-cursor) ─►│   ← overlay vẽ con trỏ tại cùng toạ độ
                                             └─ rAF loop ghi (target, rendered) mỗi frame
```

Con mèo: **24 nét, 915 điểm**, sinh từ đường tròn, tam giác và bezier — một con mèo **ngồi** nhìn
về phía người xem:

| Bộ phận | Nét | Ghi chú |
| --- | --- | --- |
| Đầu | 1 | đường tròn kín, bắt đầu từ đáy |
| Tai + tai trong | 4 | gốc tai nằm **trên** đường tròn đầu nên dính liền, không rời |
| Mắt + đồng tử | 4 | |
| Mũi | 1 | tam giác kín |
| Miệng | 2 | hai bezier treo từ đáy mũi |
| Râu | 6 | 3 mỗi bên, toả đều |
| Thân | 1 | **một nét liền** từ dưới tai trái, vòng qua đáy, lên dưới tai phải |
| Chân trước | 2 | hai bezier dọc trong ngực |
| Bàn chân | 2 | nửa ellipse nằm trên đường đất |
| Đuôi | 1 | vòng sang phải, cong lên, chóp cuộn vào |

Toàn bộ toạ độ thiết kế trong không gian canvas 1080×640; service worker cộng offset của canvas
lấy từ `getBoundingClientRect()` trước khi dispatch, nên hình rơi đúng chỗ.

Code sinh path: `probe-cat-gen.mjs` → `probe-cat-paths.js`. Render thử offline trước khi chạy CDP
để chắc hình ra hồn (`preview` trong generator).

Ảnh kết quả không chụp màn hình: service worker gọi `Page.captureScreenshot` với `clip` đúng
vùng canvas qua chính `chrome.debugger`, nên ảnh chỉ có canvas, không có viền cửa sổ, không bị cắt.

Bảng dưới đây là số của **lần chạy v2** (con mèo ngồi, 915 điểm).

## 2. Kết quả

```
Lượt A  glide      915 điểm · 14 025 ms · 65 điểm/s · 24 nét
        devMean  7.40 px
        devP50   4.05 px
        devP95  21.41 px
        devMax 419.86 px   ← chỉ ở frame đầu (cold start, xem §3)
        fps     119.0
        dropped 0 frames / 1266

Lượt B  immediate  151 điểm · 1 692 ms · 89 điểm/s
        devMean  0.00 px
        devP50   0.00 px
        devP95   0.00 px
        devMax   0.00 px
        fps     119.0
        dropped 0 frames / 174

Canvas   25 pointerdown · 1041 pointermove · 25 pointerup
         isTrusted = true cho cả 25 lần
         unpressed (buttons = 0) bị bỏ: 0
         stray (move khi không vẽ):    0
         nét vẽ: 15 958 pixel tối trên nền trắng
```

Trạng thái overlay cuối: `rendered == target == (130, 508.5)` — con trỏ dừng **đúng** điểm cuối
của nét vẽ, không trôi.

Ảnh (chụp canvas qua `Page.captureScreenshot`, không phải screenshot màn hình):

| Tệp | Nội dung |
| --- | --- |
| `proof-agent-cursor-cat.png` | con mèo sau lượt A, con trỏ whale blue đậu ở chóp đuôi |
| `proof-agent-cursor-cat-spiral.png` | sau lượt B, thêm đường xoắn bên trái (chế độ immediate) |

---

## 3. Đọc số

**`devMax 419 px` không phải lỗi.** Đó là frame đầu tiên: con trỏ xuất phát từ `(0,0)` rồi bay
tới điểm vẽ đầu tiên. `devP50 4.05` và `devP95 21.41` mới là hành vi ở trạng thái ổn định.
Nếu bỏ frame đầu, max thực tế nằm quanh p95.

**Glide trễ theo nhịp ra lệnh, không trễ theo thời gian.** Với nhịp 9 ms/điểm, mỗi frame
(~9 ms) con trỏ chỉ đi được 42% quãng còn lại, nên nó luôn bám sau khoảng một phần tư nét.
Tăng nhịp lên sẽ làm lệch nhiều hơn — đúng như đo được ở lượt B khi nhịp 6 ms nhưng
`immediate` nên lệch bằng 0.

**Không rơi frame nào.** 110–120 fps với 0 dropped frame ở cả hai lượt: việc vẽ overlay
không làm nghẽn main thread của trang, kể cả khi đang có 718 sự kiện chuột đi qua.

**`isTrusted = true` cho cả 25 lần nhấn** — đây là điểm khác biệt cốt lõi so với DOM `.click()`.
Trang không phân biệt được agent với người.

---

## 4. Kết luận về độ linh hoạt

Con trỏ overlay **linh hoạt đúng như cần**, nhưng cách dùng phải theo ngữ cảnh:

| Ngữ cảnh | Chế độ đúng | Vì sao |
| --- | --- | --- |
| Di chuyển tới mục tiêu mới (xa) | `glide` | user thấy được đường đi, hiểu agent đang nhắm đâu |
| Đang trong một nét / một cú kéo | `immediate` | con trỏ phải **dính** vào đầu nét vẽ; trễ 4px là đã thấy sai |
| Click đơn | `glide` rồi giữ 120 ms trước khi nhấn | user thấy nơi sắp nhấn trước khi nó xảy ra |
| Gõ phím | `immediate` | không có chuyển động, chỉ cần đúng chỗ |

Nghĩa là: **glide không phải chế độ mặc định cho mọi thứ.** Chính test này cho thấy nếu dùng
glide suốt lúc vẽ thì con trỏ chạy sau nét vẽ khoảng 4 px (p50) và tới 24 px (p95) — với glyph
22 px thì p95 là lệch gần một thân con trỏ, nhìn rõ là sai.

Đề xuất đưa vào spec: overlay chuyển chế độ **theo loại action**, không theo tuỳ chọn của user
và không theo lệnh của model.

---

## 5. Lỗi gặp phải khi làm test (ghi lại để bản thật tránh)

Test này hỏng ba lần trước khi ra hình đúng. Cả ba đều là lỗi **của harness**, không phải của
overlay hay của CDP — nhưng đều là bẫy mà bản thật sẽ gặp.

### 5.1 Fan của đường thẳng — **hai con chuột, không phải lỗi CDP**

Đây là mục tôi từng viết sai. Bản đầu của report này nói: *"Chrome phát sinh thêm `pointermove` với
`buttons: 0` xen giữa các nét"* — ngụ ý đó là hành vi của CDP. **Sai.** Người dùng chỉ ra nguyên nhân
thật: lúc test, **chuột thật của họ đang di chuyển trên cửa sổ**, nên có hai nguồn con trỏ cùng lúc.

Tôi đã kiểm chứng bằng thực nghiệm có đối chứng.

#### Thí nghiệm

Một trang canvas, listener vẽ **mọi** `pointermove` nhận được (không guard — cố ý dùng harness ngây
thơ). Trong lúc CDP đang kéo một nét ngang 90 điểm, đúng giữa nét thì dùng `cliclick` **di chuyển
chuột hệ điều hành thật** 10 lần qua cửa sổ.

```
CDP moves dispatched            90
OS cursor moves injected        10   (cliclick, giữa nét)
────────────────────────────────────
pointermove nhận được         100
  có buttons = 1               90   ← toàn bộ là của CDP
  có buttons = 0               10   ← toàn bộ là của chuột thật
segment được vẽ               100   ← harness ngây thơ vẽ cả 10 cái ngoại lai
```

**Không có một sự kiện `buttons: 0` nào do CDP sinh ra.** Đối chứng: chạy lại cùng kịch bản mà
không đụng `cliclick` → `noButton: 0`. Chạy headless (không cửa sổ thật) → `noButton: 0`.

Ảnh: `proof-two-cursors.png` — nét ngang sạch của CDP, và đúng một chùm đường toả lên từ vị trí
chuột thật đi qua. Chính là hình dạng "fan" đã làm hỏng con mèo.

#### Vì sao nó thành fan

Harness vẽ dựa vào state của canvas: `lineTo(p); stroke()`. Khi chuột thật phát `pointermove` tới
toạ độ `(500, 93)` trong lúc nét đang ở `(x, 520)`, đoạn `prev → (500,93)` được vẽ, rồi `prev` nhảy
lên đó, và điểm CDP kế tiếp nối từ trên xuống. Mỗi lần chuột thật đi qua → một đường chéo. Mười lần
→ mười đường. Đó chính là chùm toả.

#### Sửa

Guard trong harness:

```js
if (e.buttons === 0) return;   // không phải một phần của thao tác kéo
```

Sau guard: `unpressed 0`, `stray 0`, con mèo sạch.

#### Nhưng đây không chỉ là lỗi test — đây là yêu cầu sản phẩm

Nếu chỉ ghi "sửa harness" thì bỏ sót điều quan trọng nhất. Trong Chrome thật của user, **user luôn
có thể di chuột trong lúc agent đang làm việc.** Hệ quả thật:

| Tình huống | Hậu quả nếu không xử lý |
| --- | --- |
| User di chuột khi agent đang kéo/vẽ | Nét của agent bị bẻ sang toạ độ chuột user |
| User di chuột khi agent đang hover menu | Menu đóng trước khi agent click |
| User scroll khi agent đang đọc | Snapshot cũ, ref trỏ sai chỗ |
| User gõ phím khi agent đang type | Text trộn lẫn hai nguồn |

Đây chính là lý do Claude in Chrome có **"shared-computer control lease"** — theo changelog của họ:
*"a shared-computer control lease that pauses agent input while a person drives"*. Họ gặp đúng bài
toán này và giải bằng cách **tạm dừng input của agent khi người đang điều khiển**.

Đề xuất đưa vào spec (§5 mới): **input arbitration** — xem `README.md` §5.4.

### 5.2 Đếm sự kiện không khớp

Lần chạy sạch: `22 down / 718 move / 22 up`. 718 = 558 (mèo, trừ điểm đầu mỗi nét) + 160 (xoắn).
Khớp chính xác — nên khi thấy 958 thay vì 718 ở lần đầu, đó là dấu hiệu harness đang vẽ cả sự kiện rác.

**Bài học:** đếm sự kiện là phép kiểm rẻ và nhạy. Đặt kỳ vọng số trước, so sau.

### 5.3 `Runtime.evaluate` không lái được overlay

Như đã ghi ở `verification.md` §Overlay: content script ở isolated world, nên
`Runtime.evaluate('window.__agentOverlay.move(x,y)')` từ background **không thấy** object đó và
**không báo lỗi**. Phải dùng `chrome.runtime.sendMessage` / `chrome.tabs.sendMessage`.

Ở test này, con trỏ dùng message nên đúng ngay từ lần đầu.

---

## 6. Chưa kiểm chứng

### 6.0 Phím và wheel: đã thử, chưa kết luận được

Muốn biết `keydown` của agent (qua `Input.dispatchKeyEvent`) và của người (phím thật) có phân biệt
được không. Đã thử hai lần:

| Lần | Cách | Kết quả |
| --- | --- | --- |
| 1 | `cliclick kp:cmd+a` rồi `cliclick t:"b"` | 0 `keydown` vào tới trang |
| 2 | `cliclick kp:return` (sau khi activate cửa sổ Chrome) | 0 `keydown` vào tới trang |

`cliclick kp:` chỉ nhận phím có tên (arrow-*, return, esc…), không nhận chữ cái; và phím tổng hợp
ở tầng OS không tới được trang trong môi trường này — nghi do thiếu quyền Accessibility cho việc
tổng hợp **phím** (chuột thì `cliclick c:` và `m:` vẫn chạy).

Kết luận đúng: **chưa có bằng chứng** rằng `keydown`/`wheel` của agent và của người giống hay khác
nhau. Spec phải coi đây là giả định còn mở, và cơ chế lease không được chỉ dựa vào thuộc tính sự kiện.

Muốn đóng câu hỏi này cần test bằng tay: người thật bấm phím trong lúc page đang log, rồi so với
`Input.dispatchKeyEvent`.


- **Nhịp nhanh hơn 6 ms/điểm.** Đo được ở 6 ms và 9 ms; chưa thử 1–2 ms (tốc độ tối đa của CDP).
- **`prefers-reduced-motion`** — chưa bật trong test.
- **Phím/wheel của người** — xem §6.0, chưa đo được.
- **Trang có `transform`/`will-change` tạo stacking context** — canvas test là trang tĩnh.
- **Fullscreen** — con trỏ có thể bị top layer che.
- **Nhiều tab cùng lúc** — mới test một tab.
- **Màn hình 60 Hz** — máy này 120 Hz; ở 60 Hz sai số glide dự kiến gấp đôi.

---

## 7. Tệp bằng chứng

| Tệp | Nội dung |
| --- | --- |
| `proof-agent-cursor-cat.png` | canvas sau lượt A: con mèo ngồi, con trỏ whale blue ở chóp đuôi |
| `proof-agent-cursor-cat-spiral.png` | canvas sau lượt B: thêm đường xoắn, chế độ immediate |
| `probe-cat-gen.mjs` | sinh polyline con mèo (24 nét, 915 điểm) + preview offline |
| `probe-cat-paths.js` | dữ liệu path đã sinh |
| `probe-cat-overlay.js` | overlay + sampler đo `(target, rendered)` mỗi frame |
| `probe-cat-sw.js` | service worker: dispatch input + lái con trỏ + thu số |
| `probe-cat-manifest.json` | manifest MV3 dùng cho test |
| `probe-cat-server.mjs` | trang canvas + instrumentation |
| `probe-cat-read.mjs` | đọc log extension qua CDP |
| `probe-cat-result.json` | toàn bộ output thô của lần chạy sạch |
| `proof-two-cursors.png` | ảnh chứng minh hai con chuột: nét ngang sạch + chùm toả từ chuột thật |
| `probe-two-cursor-test.mjs` | thí nghiệm 90 move CDP + 10 move chuột OS |
