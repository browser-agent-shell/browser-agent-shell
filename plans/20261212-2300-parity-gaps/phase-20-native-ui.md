---
phase: 20
name: native-ui
title: UI của trình duyệt — HTTP auth và permission prompt
depends_on: [19]
priority: P2
files_owned:
  - shared/mcp-tools.mjs
  - extension/src/sw.js
  - extension/src/auth.js
  - extension/src/permissions.js
  - extension/src/bridge-client.mjs
  - README.md
  - tests/unit/tools-schema.test.mjs
  - tests/e2e/auth.spec.mjs
  - tests/e2e/permissions.spec.mjs
gate: G-Auth, G-Permission
---

# Phase 20 — UI của trình duyệt

## Vấn đề

`page_dialog` phủ `alert/confirm/prompt/beforeunload/pagehide` — đủ cho dialog JS. Nhưng ba thứ
sau là **UI của Chrome**, không phải DOM, nên `page_click` không chạm tới và `page_snapshot`
không thấy:

1. **HTTP basic auth (401).** Trang staging, router, Prometheus, Jenkins đều dùng. Trang đứng ở
   hộp thoại đăng nhập native; mọi `page_snapshot` sau đó chỉ thấy body rỗng.
2. **Permission prompt** (geolocation, camera, microphone, notification, clipboard). Trang gọi
   API, Chrome hiện bubble ở góc; agent chờ mãi một promise không bao giờ resolve.
3. **Print preview.** Là WebUI (`chrome://print`), không điều khiển được.

## Task

### T20.1 — `page_auth` qua `Fetch.authRequired`

`extension/src/auth.js`:

1. `Fetch.enable { patterns: [{ urlPattern: '<origin>/*', requestStage: 'Request' }] }`.
2. Khi `Fetch.requestPaused` → `Fetch.continueRequest`. Khi `Fetch.authRequired` →
   `Fetch.continueWithAuth` với `{ response: 'ProvideCredentials', username, password }`.
3. `Fetch.disable` trong `finally`.

**Đây là tool nguy hiểm nhất về vận hành, và phải viết rõ:** `Fetch.enable` giữ **mọi** request
khớp pattern. Một handler quên `continueRequest` là trang treo ở request đầu tiên, trông như
"mạng hỏng". Vì vậy:

- `urlPattern` chỉ là origin đích, không phải `*`;
- nhánh `requestPaused` **luôn** continue, kể cả khi không có auth đang chờ;
- có timeout cứng (10 s): hết giờ thì `Fetch.disable` và trả lỗi, không để trang bị treo;
- gate phải chứng minh trang vẫn tải bình thường khi auth **không** xuất hiện (ca 4 dưới đây).

Thông tin đăng nhập đi vào `args`, và cần nói đúng mức độ lộ: `daemon/audit.mjs` chỉ ghi
`argsHash` (đã kiểm: `entry = {at, tool, argsHash, outcome, ms}`), nên audit **không** chứa mật
khẩu. Nhưng args vẫn đi qua MCP client và vào ngữ cảnh model. Vì vậy:

- log của extension ghi `origin` + `usernameLength`, không ghi username/đã ghi mật khẩu;
- mô tả tool nói rõ: chỉ dùng khi người dùng đã đưa thông tin cho phiên này.

### T20.2 — `page_grant_permission`

`extension/src/permissions.js`, `{ tabId, permissions: [...], origin? }` với danh sách đóng:
`geolocation`, `notifications`, `clipboard-read`, `clipboard-write`, `camera`, `microphone`,
`midi`, `background-sync`. Giá trị ngoài danh sách → `BAD_ARGS` (không cho agent xin quyền tuỳ ý).

**Spike bắt buộc:** `Browser.grantPermissions` / `Browser.setPermission` là domain browser; đo
xem có gửi được qua `chrome.debugger` đang attach vào **tab**.

- Gửi được → đường chính, kèm `Browser.resetPermissions` khi kết thúc phiên.
- Không gửi được → **không** giả vờ: tool trả `UNSUPPORTED` kèm câu "quyền này phải do người dùng
  bấm một lần trong trang; agent không bấm hộ được", và phase này đóng lại ở mức đó. Ghi kết quả
  đo vào chính file này.

### T20.3 — Print: không làm, và nói vì sao

Không có `page_print`, không lái `chrome://print`. Cái cần — "xuất trang này thành PDF" — làm
được bằng `Page.printToPDF` ở phase 21, không cần UI. Ghi vào
`docs/parity-with-claude-in-chrome.md` mục non-goals kèm lý do, để lần sau không ai thử lại.

## Gate

`tests/e2e/auth.spec.mjs` (G-Auth):

1. Route yêu cầu basic auth: `page_auth` đúng → trang tải, `page_get_text` thấy nội dung bảo vệ.
2. Sai mật khẩu → trả lỗi nêu 401, **không** treo, và `Fetch` đã tắt (kiểm: request sau vẫn đi).
3. Trang không có auth: `page_auth` hết giờ 10 s và trả lý do; trang **vẫn tải bình thường**
   trong và sau đó (đây là ca chống hồi quy cho `Fetch.enable`).
4. Không có mật khẩu trong `~/.chrome-agent-shell/audit.jsonl` sau khi chạy (grep chính file,
   assert không thấy chuỗi).

`tests/e2e/permissions.spec.mjs` (G-Permission):

1. Nếu spike thành công: trang gọi `navigator.geolocation.getCurrentPosition` resolve trong 3 s
   sau `page_grant_permission`; trước khi grant thì không resolve.
2. `permissions: ['serial']` → `BAD_ARGS` (ngoài danh sách đóng).
3. Nếu spike thất bại: assert tool trả `UNSUPPORTED` đúng thông điệp — gate kiểm **hành vi đã
   chọn**, không phải hành vi mong muốn.

## Kết quả thi hành (2026-12-13)

### Spike: một cái chạy được, một cái không

```
Fetch.enable { patterns, handleAuthRequests: true }   -> ok
Fetch.requestPaused / Fetch.authRequired              -> tới, kèm scheme "basic", realm "spike"
Fetch.continueWithAuth                                -> trang tải được: h1 = "secret area"
Browser.grantPermissions                               -> {"code":-32601,"message":"'Browser.grantPermissions' wasn't found"}
Browser.setPermission                                  -> {"code":-32601,"message":"'Browser.setPermission' wasn't found"}
```

**Mấu chốt của auth là `handleAuthRequests: true`.** Lần đo đầu tôi bỏ tham số này và thấy
`pauses: 0` — tưởng Fetch không hoạt động. Thực ra Fetch chỉ báo request đã pause khi được bảo
báo cả auth. Đây là ví dụ của việc "đoán là không được" suýt biến thành kết luận sai.

### Đã làm

- `page_auth` — công cụ thật. Arm (`Fetch.enable` **await xong**) → navigate → chờ kết quả →
  `Fetch.disable` trong `finally`.
- `page_permission` — trả `{ ok:false, code:'UNSUPPORTED' }` kèm lý do đo được và việc người dùng
  cần làm. Không có tool nào giả vờ.
- Tên `page_grant_permission` ban đầu bị **luật của repo chặn**: `tests/unit/tools-schema.test.mjs`
  cấm mọi tool có tên khớp `/grant|pause|resume|confirm|secret/`, vì đó là quyền giám sát của
  người dùng. Đổi thành `page_permission`. Luật đúng, tên tôi sai.

### Ba bug thật do gate bắt

1. **Fetch.enable không được chờ trước khi navigate.** `withAuthAnswer()` trả promise, tôi không
   await phần arm, nên navigation thắng cuộc đua và trang tải sau một 401 không ai trả lời. Tách
   thành `armAuth()` (await enable) → `armed.outcome` → `armed.disarm()`.
2. **Chrome không phải lúc nào cũng phát `Fetch.authRequiredResponse`.** Bản đầu chờ event đó để
   kết luận, nên lần nào cũng hết giờ dù trang đã tải đúng. Giờ kết luận dựa trên `Page.loadEventFired`
   hoặc `Page.frameNavigated` **sau khi** đã trả lời challenge — và kèm `Page.enable` vì lý do đó.
3. **Sai mật khẩu không báo lỗi ngay, mà challenge lại lần hai.** Handler cũ trả lời mãi → vòng lặp.
   Giờ: challenge thứ hai cho cùng navigation = credentials bị từ chối, kết luận `rejected`.

### Ghi chú về thông tin đăng nhập

`daemon/audit.mjs` chỉ ghi `argsHash` (không ghi args) nên mật khẩu không vào audit. Gate kiểm log
của extension: không có `alice`, không có `s3cret`, chỉ có `usernameLength: 5`. Ghi trong mô tả tool
rằng chỉ dùng khi người dùng đã đưa thông tin cho phiên này.
