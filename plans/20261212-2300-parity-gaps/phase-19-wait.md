---
phase: 19
name: wait
title: Chờ — điều kiện có thật thay vì sleep
depends_on: [16]
priority: P1
files_owned:
  - shared/mcp-tools.mjs
  - extension/src/sw.js
  - extension/src/wait.js
  - extension/src/bridge-client.mjs
  - README.md
  - tests/unit/tools-schema.test.mjs
  - tests/e2e/wait.spec.mjs
gate: G-Wait
---

# Phase 19 — `page_wait_for`

## Vấn đề (đo được)

Không có tool nào chờ. Trong suốt phiên làm việc thật, mọi bước sau một hành động đều phải
`sleep` cứng:

```sh
sleep 5; page_snapshot   # sau mỗi lần click
sleep 15; page_get_text  # chờ Grok trả lời
```

Hệ quả kép: chậm khi trang nhanh (5 s cho một form đã xong sau 300 ms), và **vẫn sai** khi trang
chậm (Grok mất 30 s; một lần tôi đọc phải trạng thái "Thought for 59s" rồi đoán). Agent không có
cách nào biết "đã xong" ngoài việc đoán.

## Task

### T19.1 — Một tool, bốn loại điều kiện

`page_wait_for { tabId, kind, ... , timeoutMs = 10000, pollMs = 100 }`

| `kind` | Tham số | Xong khi |
| --- | --- | --- |
| `selector` | `selector`, `state: visible\|hidden\|attached` | Phần tử khớp selector ở đúng trạng thái |
| `text` | `text`, `exact?: false` | Text xuất hiện trong body (so khớp sau khi gộp khoảng trắng) |
| `idle` | `quietMs = 500` | Không có request mạng và không có mutation DOM trong `quietMs` |
| `navigation` | — | `document.readyState === 'complete'` trên một document **mới** so với lúc gọi |

`timeoutMs` tối đa 30000 — một tool chờ vô hạn là một tool treo.

### T19.2 — Một round trip, không phải vòng poll từ ngoài

Cài đặt bằng **một** `Runtime.evaluate` với `awaitPromise: true`: promise trong trang tự
`MutationObserver` + `setInterval` và resolve khi khớp hoặc khi hết giờ. Lý do: poll từ service
worker nghĩa là 10 lần/giây × CDP round trip, đúng thứ làm chậm trang đang được điều khiển.

Với `kind: 'idle'`, cần thêm tín hiệu mạng: `Network.enable` + đếm `Network.requestWillBeSent` /
`Network.loadingFinished` trong `extension/src/wait.js`, rồi kết hợp với "không mutation" đo trong
trang. Chỉ bật `Network` trong lúc chờ và tắt sau — cùng nguyên tắc `finally`.

### T19.3 — Trả về cái đo được

`{ ok, waitedMs, kind, matched: {…}, timedOut }`.

- Hết giờ → **không** phải lỗi im lặng: trả `ok: false`, `timedOut: true`, và một mô tả trạng thái
  lúc bỏ cuộc (với `selector`: số phần tử khớp hiện tại; với `text`: 120 ký tự đầu của body) để
  agent quyết định bước tiếp thay vì thử lại mù.
- `navigation`: trả `url`, `title`, `documentId` mới, để agent nối vào `page_snapshot` mà không
  sợ ref cũ.

### T19.4 — Không thay thế các kiểm tra đã có

`page_scroll` đã báo `scrolled: false` khi không cuộn được; `page_upload` đã đọc lại bằng chứng.
`page_wait_for` là để **chờ**, không phải để thay chứng cứ. Ghi rõ trong mô tả tool.

## Gate

`tests/e2e/wait.spec.mjs` (G-Wait):

1. Trang chèn `#done` sau 700 ms → `kind: 'selector'` trả `waitedMs` trong khoảng 650–3000 ms và
   `ok: true`; gọi lại khi phần tử đã có → trả gần như tức thì (`waitedMs < 200`).
2. `timeoutMs: 500` trên trang không bao giờ có phần tử → `ok: false`, `timedOut: true`, và
   message nêu số phần tử khớp (0).
3. `kind: 'text'` trên text được đặt sau 400 ms.
4. `kind: 'navigation'` qua một link điều hướng thật: trả `url` mới và `documentId` khác.
5. `kind: 'idle'` trên trang fetch lặp 3 lần cách nhau 300 ms → chỉ xong sau lần cuối cộng `quietMs`.
6. Timeout tối đa bị schema chặn: `timeoutMs: 99999` → `BAD_ARGS` trước khi chạm trang.

## Rủi ro đã biết

- `kind: 'idle'` trên SPA có websocket/polling định kỳ sẽ không bao giờ "idle". Ghi trong mô tả:
  dùng `selector`/`text` cho SPA; `idle` cho trang tĩnh và tải file.
- `awaitPromise` giữ một `Runtime.evaluate` mở tới 30 s. Nếu người dùng giật lại tab (lease), giá
  trị chờ phải bị bỏ: kiểm `lease.isPaused()`/`LEASE_LOST` trước khi trả về, để một cái chờ dài
  không che mất việc người dùng đã giành quyền điều khiển.

## Kết quả thi hành (2026-12-13)

`G-Wait` xanh, số đo thật:

```
{"selector":669,"quick":1,"timedOut":604,"idle":707}
```

- phần tử xuất hiện ở 700 ms → `page_wait_for` trả ở 669 ms (không phải chờ hết hạn);
- phần tử đã có sẵn → 1 ms;
- hạn 600 ms → trả ở 604 ms với `ok:false, timedOut:true` và `matched.count: 0`;
- `idle` với `quietMs: 400` → 707 ms.

### Ba điều chỉnh so với plan

1. **`documentId` lấy từ `chrome.webNavigation`, không phải từ trang.** Bản đầu đọc
   `globalThis.__agentShellRefs.documentId` trong page — biến đó chỉ tồn tại **sau** một lần
   snapshot, nên với tab chưa snapshot thì trả `null` và gate bắt được ("and the new
   documentId"). `refs.currentDocumentId()` hỏi thẳng browser và luôn có.
2. **`idle` cần cả hai phía.** Trang tự đo được "không mutation", nhưng không thấy được request
   mà trình duyệt tự phát. `waitForNetworkQuiet` bật `Network.enable` **chỉ trong lúc chờ**, đếm
   request đang bay, rồi `Network.disable` trong `finally` — bật lâu sẽ ghi lại toàn bộ hoạt động
   duyệt web của người dùng, việc không thuộc tool này.
3. **Timeout là câu trả lời, không phải exception.** `page_wait_for` trả `ok:false` +
   `timedOut:true` + trạng thái lúc bỏ cuộc (số phần tử khớp, hoặc 120 ký tự đầu của body). Nếu nó
   ném lỗi thì mọi caller phải bọc try/catch cho một chuyện không phải lỗi.

### Giới hạn đã biết, đã ghi trong code

`kind: 'idle'` trên SPA có polling/websocket định kỳ sẽ không bao giờ "idle" — dùng `selector`
hoặc `text` cho SPA. `page_wait_for` là để **chờ**, không thay thế bằng chứng: các tool hành động
vẫn phải tự báo cái chúng đo được.
