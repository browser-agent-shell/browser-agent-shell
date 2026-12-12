# Verification log

Ngày: 2026-12-12. Môi trường: macOS, Chrome for Testing 151.0.7922.34, Node 22.20.0.

Mục đích: chứng minh **kiến trúc cốt lõi chạy được** trước khi cam kết xây dựng, thay vì
suy luận từ tài liệu.

## Cách chạy

```sh
# 1. Trang test: canvas vẽ nét, có đếm isTrusted
node server.mjs            # http://127.0.0.1:7788/

# 2. Chrome for Testing, profile tạm, load extension probe
"Google Chrome for Testing" \
  --user-data-dir=/tmp/dbgtest/profile \
  --load-extension=/tmp/dbgtest/ext \
  --no-first-run --no-default-browser-check \
  --remote-debugging-port=9333 \
  http://127.0.0.1:7788/

# 3. Đọc log extension qua CDP vào service worker
node read.mjs
```

Extension probe: `probe-manifest.json` + `probe-sw.js` (trong thư mục này).

## Kết quả

```json
[
  { "step": "found-tab", "tabId": 1406163318, "url": "http://127.0.0.1:7788/" },
  { "step": "attached" },
  { "step": "ax-tree", "nodes": 4 },
  { "step": "box-raw", "boxRaw": "{\"x\":0,\"y\":0,\"w\":802,\"h\":602}" },
  { "step": "dispatched-mouse" },
  {
    "step": "canvas-result",
    "result": { "darkPixels": 2802, "strokes": 2, "trusted": [true, true] }
  },
  { "step": "tab-group", "gid": 1531232043, "title": "Agent", "color": "purple" },
  { "step": "done" }
]
```

Diễn giải:

| Bước | Ý nghĩa |
| --- | --- |
| `attached` | `chrome.debugger` cấp CDP **mà không cần cổng remote-debugging** trên profile thật |
| `ax-tree: 4` | Accessibility tree đọc được — nền tảng thay cho DOM-walk heuristic |
| `darkPixels: 2802` | Nét vẽ **thực sự xuất hiện** trên `<canvas>` |
| `trusted: [true, true]` | Event là **trusted thật**, không phải synthetic → vượt được `event.isTrusted` |
| `tab-group` | `chrome.tabs.group` + `tabGroups.update` tạo group "Agent" màu purple |

## Bằng chứng hình ảnh

`proof-tabgroup-canvas.png` — chụp cửa sổ Chrome sau khi probe attach:

- Tab group **"Agent" màu tím** hiện trên tab strip (góc trái trên).
- Nét vẽ zigzag trên canvas là kết quả của `Input.dispatchMouseEvent`.
- **Không có** infobar "being debugged" trong build này (chỉ có notice của bản for-testing).

## Điều này chưa chứng minh

Cần kiểm lại trước khi cam kết với user:

1. Hành vi trên **Chrome stable 159** (bản user thật đang dùng), không phải For Testing.
2. Infobar: tài liệu Chrome nói có, quan sát ở đây không thấy → phải xác nhận trên stable.
3. Side panel + tab group + debugger **cùng lúc** trong một extension.
4. Native messaging host trên stable.
5. Attach thất bại khi user mở DevTools — thông điệp lỗi thực tế.
6. Service worker bị suspend → attach có sống lại không (dự đoán: **không**, phải re-attach).

## Giới hạn của phép thử

- Trang test là canvas tự viết, **không phải** Canva/ChatGPT thật. Mục tiêu là chứng minh cơ chế
  trusted-input + AX tree, không phải chứng minh điều khiển được một site cụ thể.
- Không test được trên Chrome cá nhân của user vì Chrome 136+ chặn remote debugging trên profile
  mặc định — chính là ràng buộc đã dẫn tới kiến trúc này.

## Kiểm chứng chéo với bundle Claude in Chrome

Sau khi phép thử trên chạy xong, bundle thật của Claude in Chrome (1.0.112) đã được tải và đọc.
Kết quả **xác nhận** kiến trúc: họ cũng dùng `debugger` + `Input.dispatchMouseEvent` /
`Input.dispatchKeyEvent` + `tabGroups` + `sidePanel`. Chi tiết ở `claude-bundle-analysis.md`.

Điều chỉnh so với dự đoán ban đầu: họ **không** dùng CDP `Accessibility.getFullAXTree` để đọc trang,
mà dùng DOM walker tự viết (`__generateAccessibilityTree`) — cùng họ heuristic `checkVisibility`
như chromewhale. Nên rủi ro "snapshot rỗng" là có thật với cả họ, chỉ khác là họ có đường dự phòng.

---

## Overlay xanh + con trỏ agent

Mục đích: chứng minh overlay không chặn input của user, page không chạm được vào nó, và con trỏ vẽ
đúng toạ độ nơi agent thật sự click.

### Cách chạy

```sh
node server.mjs          # http://127.0.0.1:7799/ — trang có nút đếm click
"Google Chrome for Testing" \
  --user-data-dir=/tmp/ovl/profile \
  --load-extension=/tmp/ovl/ext \
  --no-first-run --no-default-browser-check \
  --window-size=1200,850 --remote-debugging-port=9344 \
  http://127.0.0.1:7799/
node read.mjs            # đọc log qua CDP vào service worker
```

Extension probe: `probe-overlay-{manifest.json,overlay.js,sw.js}` + `probe-overlay-server.mjs`.

### Kết quả

```json
[
  { "step": "overlay-host",      "present": true },
  { "step": "pointer-events",    "hostPe": "none", "pe": "none" },
  { "step": "click-through",     "before": 0, "after": 1 },
  { "step": "page-cannot-reach", "shadow": "closed(no access)" },
  { "step": "done" }
]
```

| Kết quả | Ý nghĩa |
| --- | --- |
| `present: true` | Content script chèn được overlay vào `documentElement` |
| `hostPe: none` | Host **và** con đều `pointer-events: none` |
| `click-through: 0 → 1` | Click của user **xuyên qua** overlay, vào tới nút của trang |
| `shadow: closed(no access)` | Page đọc `host.shadowRoot` → `null`; không style, không gỡ được |

Ảnh chụp: `proof-overlay-cursor.png` — khung whale blue quanh viewport, badge
"Agent is controlling this tab", con trỏ whale blue + ring nằm **trên đúng nút** mà agent bấm,
bộ đếm trang đã lên 1.

### Màu và ngôn ngữ — đo được, không phải nhìn

Content script tự trả lời trạng thái UI qua `chrome.runtime.onMessage` reply, nên kiểm chứng được bằng
số đo thay vì ước lượng bằng mắt:

```json
{ "step": "ui-state", "ui": {
    "label":           "Agent is controlling this tab",
    "badgeBg":         "rgb(12, 92, 140)",
    "badgeColor":      "rgb(255, 255, 255)",
    "frameBorder":     "rgb(12, 92, 140)",
    "cursorTransform": "translate3d(98px, 165px, 0px)",
    "ringPressed":     "0",
    "lang":            "en"
} }
```

| Đo được | Kết luận |
| --- | --- |
| `badgeBg` / `frameBorder` = `rgb(12, 92, 140)` | đúng whale blue `#0C5C8C`, không phải xanh lá |
| `badgeColor` = trắng | tương phản **7.18:1** (tính bằng công thức WCAG), đạt AAA |
| `label` = `"Agent is controlling this tab"` | overlay tiếng Anh, không phụ thuộc `navigator.language` |
| `cursorTransform` = `translate3d(98px, 165px, 0)` | trùng tâm nút, không lệch |
| `pointer-events` của host = `none` | host cũng none, không chỉ element con |

### Bẫy đã gặp: isolated world

Lần chạy đầu, con trỏ kẹt ở `(0,0)` dù đã gọi `move()`. Nguyên nhân: background gọi
`Runtime.evaluate('window.__agentOverlay.move(x,y)')` — nhưng `Runtime.evaluate` chạy ở **main world**,
còn content script sống ở **isolated world**. Object không tồn tại ở đó.

Cách đúng: `chrome.tabs.sendMessage(tabId, {type:'agent-cursor', x, y, pressed})` và để content
script tự nhận. Sau khi sửa, con trỏ vẽ đúng vị trí trên ảnh chụp.

Đây là lỗi **im lặng** — không exception nào lộ ra vì `ev()` trả về object lỗi mà probe bỏ qua.
Bài học cho bản thật: mọi lệnh lái overlay phải kiểm chứng kết quả, không fire-and-forget.

### Chưa kiểm chứng

- Glide animation, `prefers-reduced-motion`, 7 trạng thái màu.
- Fullscreen (top layer) — dự đoán `z-index` sẽ thua, cần append vào element fullscreen.
- iframe offset.
- Trang có `z-index: 2147483647` và `transform` tạo stacking context mới.
- Overlay bị SPA gỡ khi `documentElement` re-render.

---

## Vẽ con mèo + đo độ linh hoạt con trỏ

Test riêng, có số đo đầy đủ: [`cursor-flex-test.md`](cursor-flex-test.md).

Tóm tắt: **con mèo ngồi, 24 nét / 915 điểm** vẽ bằng `Input.dispatchMouseEvent`; con trỏ overlay
vẽ song song.

| Chế độ | devMean | p50 | p95 | fps | rơi frame |
| --- | --- | --- | --- | --- | --- |
| glide | 7.40 px | 4.05 px | 21.41 px | 119.0 | 0 / 1266 |
| immediate | 0.00 px | 0.00 px | 0.00 px | 119.0 | 0 / 174 |

Canvas: 25 down / 1041 move / 25 up, `isTrusted = true` cho cả 25, 0 sự kiện `buttons: 0` lọt qua,
15 958 pixel tối. Trạng thái cuối `rendered == target == (130, 508.5)`.

Ảnh: `proof-agent-cursor-cat.png` (con mèo) và `proof-agent-cursor-cat-spiral.png` (thêm đường
xoắn ở chế độ immediate). Cả hai chụp bằng `Page.captureScreenshot` với `clip` đúng vùng canvas
qua `chrome.debugger` — không dùng screenshot màn hình, nên không có viền cửa sổ và không bị cắt.

### Ba lần hỏng của harness (đã sửa)

1. **Fan đường thẳng — HAI CON CHUỘT, không phải lỗi CDP.** Người dùng chỉ ra đúng nguyên nhân:
   chuột thật của họ đang di chuyển trên cửa sổ trong lúc agent vẽ. Đã kiểm chứng có đối chứng:
   90 move từ CDP → `buttons: 1` cả 90; 10 move từ `cliclick` (chuột OS thật) → `buttons: 0` cả 10.
   Không có một sự kiện `buttons: 0` nào do CDP sinh ra (headless và headed đều 0). Sửa harness:
   guard `buttons === 0` + track `prev` thủ công. Ảnh: `proof-two-cursors.png`.
   → Kéo theo yêu cầu **input arbitration** cho bản thật (README §5.4).
2. **Đếm sự kiện sai** — 958 thay vì 718 chính là dấu hiệu đầu tiên. Đặt kỳ vọng số trước, so sau.
3. **`Runtime.evaluate` không lái được overlay** — isolated world, im lặng không lỗi (xem trên).
