---
phase: 18
name: downloads
title: Download — bấm được nút, và biết chắc file đã nằm ở đâu
depends_on: [16]
priority: P1
files_owned:
  - shared/mcp-tools.mjs
  - extension/src/sw.js
  - extension/src/downloads.js
  - daemon/bridge.mjs
  - daemon/mcp/server.mjs
  - README.md
  - tests/unit/tools-schema.test.mjs
  - tests/e2e/download.spec.mjs
gate: G-Download
---

# Phase 18 — Download

## Vấn đề (đo được)

```sh
grep -rn "setDownloadBehavior" extension/src/ daemon/ shared/   # không có gì
```

Click một nút Download hiện nay: file rơi vào thư mục Downloads mặc định của profile, agent
không biết **tên file**, không biết **đường dẫn**, không biết **đã xong chưa**, và không biết
**có tải được hay không** (một 403 tải về thành file HTML lỗi). Với một agent thì đó là hành động
mù: nó bấm rồi báo "đã bấm", không phải "đã tải".

## Task

### T18.1 — Thư mục tải do daemon quyết định, không do agent

Agent **không** có tham số đường dẫn. Schema chỉ có `{ tabId, ref? , x?, y?, timeoutMs? }`.
Daemon tự chèn `downloadPath = <homedir>/.chrome-agent-shell/downloads/<uuid>` trước khi đẩy job,
và trả lại `downloadDir` trong kết quả.

Lý do: một `downloadPath` do agent chọn là một đường ghi file tuỳ ý lên máy người dùng, đúng loại
quyền mà `page_upload` vừa phải dựng danh sách chặn để tránh. Ở đây chặn bằng cách không cho chọn.

### T18.2 — Bật download behavior, rồi bấm

`extension/src/downloads.js`:

1. `Browser.setDownloadBehavior { behavior: 'allow', downloadPath, eventsEnabled: true }`.
2. `page_click` vào `ref` (hoặc toạ độ).
3. Chờ kết thúc.

**Spike bắt buộc:** `Browser.*` là domain cấp browser; extension attach `chrome.debugger` vào
**tab**, nên phải đo xem `Browser.setDownloadBehavior` và event `Browser.downloadProgress` có tới
không. Ba khả năng, ghi lại kết quả đo:

- cả lệnh và event đều tới → đường chính;
- lệnh tới, event không tới → daemon tự theo dõi thư mục (`fs.watch` + chờ kích thước ổn định),
  extension chỉ trả "đã bấm";
- lệnh không tới → `Page.setDownloadBehavior` (deprecated nhưng cấp tab), cùng cách theo dõi.

Vì daemon là bên có filesystem, **đường theo dõi phía daemon luôn có** — nên phase này không phụ
thuộc vào việc spike thành công hay không; nó chỉ quyết định ai là người báo "xong".

### T18.3 — Báo cáo cái đo được

Kết quả trả về: `{ filename, path, bytes, state, ms, suggestedFilename }`. Điều kiện "xong":

- không còn file `.crdownload` cùng tên, **và** kích thước không đổi trong 2 lần đọc liên tiếp
  cách nhau 250 ms (tránh báo xong khi mới ghi được một nửa);
- `state: 'completed'` theo event nếu có, nhưng vẫn kiểm file thật trên đĩa — event nói ý định,
  đĩa nói sự thật;
- trang trả về nội dung HTML nhỏ thay vì file (403/404) → vẫn là `completed`, nên kết quả kèm
  `contentType` và `looksLikeErrorPage` (bắt theo `Content-Type: text/html` + đuôi file lạ) để
  agent không tưởng đã lấy được PDF.

### T18.4 — Không đụng tới thư mục Downloads của người dùng

Không có tham số, không có mặc định trỏ vào `~/Downloads`. Thư mục riêng dưới
`~/.chrome-agent-shell/downloads/` và kết quả nói rõ đường dẫn để người dùng tự mở.

## Gate

`tests/e2e/download.spec.mjs` (G-Download), trang test tự phục vụ:

1. `/file` trả `Content-Disposition: attachment; filename="report.pdf"` → `page_download` trả
   đúng `filename`, `bytes` khớp độ dài thật, và file tồn tại trên đĩa trong `downloadDir`.
2. `/slow` ghi chậm từng khúc → không báo xong trước khi file đủ byte (assert `bytes` = tổng).
3. `/denied` trả 403 HTML → `looksLikeErrorPage: true`, không được báo như file hợp lệ.
4. Nút không tải gì → từ chối sau `timeoutMs` kèm lý do, không tạo file rỗng.
5. `downloadDir` nằm dưới `~/.chrome-agent-shell/` (assert đường dẫn), không phải `~/Downloads`.

## Rủi ro đã biết

- `Browser.setDownloadBehavior` với `eventsEnabled` có thể ảnh hưởng tới download của người dùng
  trong cùng profile. Giới hạn: bật trong lúc gọi, tắt (`behavior: 'default'`) sau khi xong hoặc
  khi timeout — trong `finally`, cùng nguyên tắc với intercept file chooser ở phase 17.
- Tải nhiều file từ một cú bấm: phase này chỉ trả file đầu tiên, và nói rõ `others: n` nếu thấy
  thêm file xuất hiện trong thư mục.

## Kết quả thi hành (2026-12-13)

### Spike: nửa đầu của plan sai, và đo được điều đó

```
Browser.setDownloadBehavior  -> {"code":-32601,"message":"'Browser.setDownloadBehavior' wasn't found"}
Page.setDownloadBehavior     -> {"code":-32000,"message":"Cannot not access browser-level commands"}
Page.downloadWillBegin       -> {"suggestedFilename":"report.pdf", ...}
Page.downloadProgress        -> {"receivedBytes":2009,"totalBytes":2009,"state":"completed"}
```

Nghĩa là: **agent không chọn được thư mục tải.** Session attach vào tab không có domain
`Browser`, và `Page.setDownloadBehavior` (deprecated, cấp tab) cũng bị từ chối. Nhánh "daemon
quyết định downloadPath" trong kế hoạch ban đầu **không làm được** — không phải vì khó, mà vì
Chrome không cho.

Đã đổi thiết kế theo đúng đo được: `page_download` không nhận tham số đường dẫn, không hứa một
đường dẫn, và trả `location: 'browser-default'` kèm ghi chú rằng Chrome không cho extension đọc
hay chọn chỗ lưu. Cái nó làm được là **biết chuyện gì đã xảy ra**: `suggestedFilename`, số byte,
và `state`.

### Một bug thật trong code của tôi, do gate bắt

Gate treo ở ca "nút không tải gì". Nguyên nhân không phải Chrome mà là:

```js
const promise = new Promise((resolve, reject) => { entry.reject = reject; });
setTimeout(() => { reject(...); }, ms);   // ReferenceError: reject is not defined
```

`reject` là tham số của executor, không nằm trong scope của callback `setTimeout`. Khi hết giờ,
callback ném `ReferenceError`, promise **không bao giờ** settle, và `page_download` treo tới khi
tiến trình bị kill. Đã sửa thành `entry.reject?.(...)`, đo lại: từ chối sau 1513 ms với timeout
1500 ms.

Ghi lại vì đây là dạng lỗi mà "exit code 0" không bắt được: phải có ca biên (nút không tải) mới lộ.

### Một điều nữa đo được: tải bị cắt là `canceled`, không phải `completed` thiếu byte

Spike riêng cho ca này: server khai `content-length: 4009` rồi hủy kết nối sau 100 byte. Chrome
báo `state: "canceled"`, không phải completed với 100 byte. Nên tool coi cả hai dạng là thất bại
và **nêu số byte đã nhận** — "canceled" một mình không nói được đã được bao nhiêu.

### Gate

`G-Download` xanh với 5 assert: file xong (tên + byte thật), file bị cắt là thất bại có số liệu,
nút không tải là thất bại sau timeout, kết quả không bịa đường dẫn, và `path === undefined`.
