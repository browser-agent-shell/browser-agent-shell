# Daemon — bridge, MCP server, pairing

Daemon Node ≥ 22, không dependency runtime, chỉ nói chuyện qua loopback. Nó là
thứ duy nhất giữ "cổng duyệt": agent gọi tool qua MCP nên mỗi call đi qua policy
của agent, thay vì tool do extension tự đăng ký (kiểu đó mang
`ApprovalRequirement::Auto` và bỏ qua mọi bước duyệt — README §4.2).

```
agent ──MCP stdio──► daemon ──HTTP loopback (long-poll)──► extension ──chrome.debugger──► Chrome
```

Thư mục:

| File | Việc |
| --- | --- |
| `daemon/bridge.mjs` | HTTP loopback, gate Origin/Host, job queue, long-poll |
| `daemon/pairing.mjs` | HMAC trên nonce dùng một lần, secret, proof |
| `daemon/policy.mjs` | kill switch ở daemon + chặn trang privileged |
| `daemon/audit.mjs` | JSONL audit, args chỉ còn hash |
| `daemon/mcp/server.mjs` | MCP JSON-RPC 2.0 trên stdio |
| `daemon/run.mjs` | nối bridge + MCP, xử lý SIGINT/SIGTERM |
| `shared/mcp-tools.mjs` | 13 tool schema — nguồn duy nhất |
| `extension/src/install-host.mjs` | sinh native messaging host manifest |

## Chạy

```sh
npm run daemon                 # = node daemon/mcp/server.mjs
node daemon/run.mjs            # tương đương
```

| Env | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `AGENT_SHELL_PORT` | `8899` | cổng loopback; `0` = OS chọn (test) |
| `CAS_BRIDGE_SECRET` | 32 byte random mỗi lần chạy | secret HMAC |
| `CAS_AUDIT_PATH` | `~/.browser-agent-shell/audit.jsonl` | nơi ghi audit |

stdout **chỉ** chứa message MCP. Mọi thứ khác (cổng đang nghe, audit path, cảnh
báo late result) đi ra stderr.

## Vì sao long-poll, không phải SSE

README §4 vẽ "HTTP + SSE", nhưng MV3 không cho phép: **`EventSource` không tồn
tại trong service worker**. Không có `EventSource` thì SSE chỉ còn cách tự đọc
`fetch` stream và tự parse `text/event-stream` — một parser tự viết, không có
reconnect của browser, và service worker có thể bị Chrome kill giữa stream bất cứ
lúc nào. Khi đó extension không biết mình đã mất kết nối hay chưa.

Long-poll cho **cùng ngữ nghĩa push** bằng đúng một `fetch` thường:

- extension gọi `GET /jobs?wait=20000`; daemon giữ request tối đa 20 s;
- có job → trả `{ job }` ngay; hết 20 s → `204`;
- worker bị kill thì request chết theo, và vòng lặp sau tự nhiên sạch — không có
  trạng thái "stream treo" để dọn;
- không cần quyền mới, không cần TLS, không cần thư viện.

Đánh đổi: một request mỗi 20 s thay vì một kết nối dài. Trên loopback, đó là
nhiễu không đáng kể.

## Pairing — không có token trong browser

Token nằm trong browser thì đọc được và dùng được mãi. Nonce thì không: nó do
daemon phát, dùng một lần, hết hạn. Kẻ chiếm được cổng lúc không có session
không học được gì dùng lại được (README §4.3).

1. `GET /challenge` → `{ nonce, expiresInMs }` (`expiresInMs` = 60 000), kèm header
   `x-cas-challenge-proof: HMAC-SHA256(secret, `${nonce}.challenge`)`. Client attach
   kiểm header này **trước** khi gửi body đã ký; sai thì `BAD_PROOF` và không gửi gì
   (body có thể chứa password của `page_auth`).
2. Mọi request sau đó mang ba header:

   ```
   x-cas-nonce: <nonce>
   x-cas-ts:    <ms epoch>
   x-cas-hmac:  HMAC-SHA256(secret, `${nonce}.${ts}.${METHOD}.${path}.${sha256(body)}`) hex
   ```

   - `METHOD` viết hoa (`GET`, `POST`).
   - `path` là **pathname, không gồm query string** (`/jobs`, không phải
     `/jobs?wait=20000`).
   - `body` là **byte thô** của body (GET: rỗng, tức `sha256('')`).
   - `ts` phải lệch ≤ **±5000 ms** so với đồng hồ daemon.
3. Nonce bị **xoá ngay lần đầu được trình ra**, kể cả khi chữ ký sai — thử lại
   với cùng nonce là 403. Nonce chưa dùng hết hạn sau 60 s; tối đa 256 nonce mở.
   Đầy thì `/challenge` trả **429** `TOO_MANY_CHALLENGES`, không đẩy nonce cũ ra.
   Header và nonce được kiểm **trước** khi đọc body; body của `/call` tối đa 1 MiB.
4. Response thành công mang `x-cas-proof: HMAC-SHA256(secret, `${nonce}.ok`)` hex.
   Client **phải** verify proof trước khi tin body.

Secret: `CAS_BRIDGE_SECRET` nếu có, ngược lại 32 byte random lúc khởi động và
không ghi ra đĩa ở phía daemon. Production: native messaging host chuyển secret
sang extension. Test: `pairing.setSecret(secret)` + inject vào
`chrome.storage.local` key `bridge.secret`.

401 không được dùng: mọi từ chối là **403** với `code` phân biệt — `FORBIDDEN_HOST`,
`FORBIDDEN_ORIGIN`, `UNAUTHORIZED`. Nhờ vậy "gate origin chạy trước credential"
kiểm chứng được bằng code, không chỉ bằng thứ tự đọc code.

## Gate Origin/Host (chống DNS rebinding)

Chạy **trước** khi đọc credential, và trước cả `/health`:

- `Host` phải là `127.0.0.1`, `localhost` hoặc `[::1]` (port bỏ qua) → sai: 403
  `FORBIDDEN_HOST`.
- `Origin` vắng mặt, hoặc `http://127.0.0.1[:port]` / `http://localhost[:port]`
  → hợp lệ. Có Origin khác: 403 `FORBIDDEN_ORIGIN`.
- Ngoại lệ hẹp: `trustedExtensionOrigins` (mặc định `chrome-extension://<id>` của
  chính extension này, id lấy từ `manifest.json`). Chrome gửi Origin đó khi
  service worker `fetch` sang loopback; tin đúng một id thì hẹp hơn tin mọi
  `chrome-extension://`, và request vẫn cần secret.

Request bị chặn ở gate này **không tiêu** nonce (test
`valid credentials with a bad Origin …`).

## Endpoints

| Method + path | Auth | Trả về |
| --- | --- | --- |
| `GET /health` | không | `{ ok:true, startedAt, version }` |
| `GET /challenge` | không | `{ nonce, expiresInMs }` |
| `POST /call` | HMAC | `{ ok:true, result }` hoặc `{ ok:false, code, message }` |
| `GET /jobs?wait=20000` | HMAC | `{ job:{ id, tool, args, clientId } }` hoặc `204` |
| `POST /jobs/:id/result` | HMAC | `{ ok:true, accepted:true\|false }` |

Body tối đa 32 MiB mỗi request (một screenshot base64 vừa; quá thì `413 BODY_TOO_LARGE`).

`POST /call` là đường **agent-facing**: nó enqueue job rồi chờ extension. MCP
`tools/call` đi đúng đường đó (`bridge.callTool`). Cả hai cùng chịu validation +
policy + audit.

## Job flow

```
tools/call ─┐
POST /call ─┴─► validate ─► policy.evaluate ─► enqueue ─┐
                                                       │ GET /jobs?wait
                                         extension ◄───┘
                                         extension ───► POST /jobs/:id/result
                                                        └─► call trả kết quả
```

- Job có hai hạn chờ, vì "chưa ai nhận" và "đang chạy mà chậm" đòi hai phản ứng ngược nhau:
  - **Hạn giao**: chưa được extension nhận trong **30 s** (`jobTimeoutMs`) →
    `{ ok:false, code:'NOT_DELIVERED', mayHaveRun:false }`. Job bị xoá khỏi queue nên chắc chắn
    chưa chạy; gọi lại an toàn.
  - **Hạn chạy**: tính từ lúc giao, theo tool và tham số (`execBudgetMs`: `timeoutMs` của
    download/auth/wait, `budgetMs` của snapshot, số điểm của drag, cộng 30 s nếu tool có thể chờ
    người dùng confirm, cộng 5 s biên) → `{ ok:false, code:'RESULT_TIMEOUT', mayHaveRun:true,
    started, jobId }`. Hành động có thể vẫn hoàn tất trong trình duyệt; agent phải kiểm tra trang
    trước khi gọi lại.
- Extension gửi `POST /jobs/:id/ack` khi bắt đầu chạy job; `started` trong `RESULT_TIMEOUT` lấy từ đó.
- Result đến muộn: nhận `200 { accepted:false }`, chỉ log, **không** chuyển cho ai.
- Caller biến mất (request close, hoặc MCP `notifications/cancelled`) trước khi job được giao →
  job bị cancel (`ABORTED`), không chạy. Job **đã giao** thì không gọi lại được; với MCP, request đã
  huỷ không nhận response.
- Kết quả extension trả (`ok:false, code`) được chuyển nguyên văn — daemon không
  đổi `TAB_NOT_OWNED`, `SENSITIVE_FIELD`, `PAUSED`… thành lỗi khác.

## Policy

`daemon/policy.mjs` chỉ làm hai việc, và không chép lại logic DOM của extension:

1. **Kill switch.** `setPaused(true)` chặn mọi action tool **tại daemon**; read
   tool vẫn chạy. Extension cũng chặn — đây là defence in depth.
2. **Trang privileged.** `page_navigate` tới `chrome://`, `chrome-extension://`,
   `edge://`, `about:`, `devtools://`, `file://`, Web Store
   (`chrome.google.com/webstore`, `chromewebstore.google.com`) → `PRIVILEGED_PAGE`
   trước khi queue.

Không đoán field nhạy cảm từ `page_type`: extension có metadata thật
(`isSensitive`), daemon chỉ chuyển tiếp.

## Audit

JSONL tại `CAS_AUDIT_PATH` hoặc `~/.browser-agent-shell/audit.jsonl`:

```json
{"at":1797088057069,"tool":"page_type","argsHash":"44136fa355b3678a","outcome":"timeout","ms":121,"code":"TIMEOUT"}
```

- `outcome`: `ok | refused | aborted | error | timeout`.
- `argsHash` = HMAC-SHA256 với khoá riêng mỗi lần cài (`audit-key`, 0600, cạnh file
  log) của JSON canonical (key sắp xếp, mọi cấp), cắt 16 hex. `text`, `password`,
  `promptText`, `username` bị bỏ khỏi phần được băm.
- Có thêm `tabId`, `clientId` (client MCP gửi call), `jobId` khi có.
- Từ chối ở tầng MCP (sai schema) cũng được ghi.
- Xoay vòng khi file vượt 5 MB, giữ 3 file cũ (`audit.jsonl.1` … `.3`).
- **Không bao giờ** ghi: text đã gõ, giá trị field, page text, screenshot, secret.
  Chỉ các field trên được ghi; `record()` bỏ mọi field lạ.
- Ghi lỗi (đĩa đầy…) chỉ log ra stderr, không làm hỏng call.

## MCP

- stdio, JSON-RPC 2.0 newline-delimited; thương lượng `protocolVersion`: nhận
  `2025-11-25`, `2025-06-18`, `2024-11-05` và trả đúng phiên bản client xin, phiên bản lạ
  nhận bản mới nhất. `serverInfo.name` `"browser-agent-shell"`.
- Request trước `initialize` (trừ `ping`) bị từ chối.
- Mỗi process MCP có một `clientId`. Tab do client nào mở thì chỉ client đó đóng,
  đổi group, zoom hay resize được.
- Process MCP không giữ bridge: nó attach vào daemon nền (`--serve`), tự khởi động
  daemon đó nếu chưa chạy. Một client thoát không làm mất call của client khác. Khi
  đặt `AGENT_SHELL_PORT` (test, instance thứ hai) process giữ bridge như cũ, trừ khi
  có `CAS_SHARED_DAEMON=1`.
- Hỗ trợ `initialize`, `notifications/initialized`, `tools/list`, `tools/call`,
  `ping`, `shutdown`, `exit`; method lạ → `-32601`.
- `tools/call` tool lạ → `-32602`, message **nêu tên tool**. Sai schema: `-32602` với
  phiên bản cũ; từ `2025-11-25` là kết quả `isError:true` code `BAD_ARGS` để model tự sửa.
- Tool chạy xong: `content: [{ type:'text', text: JSON.stringify(result) }]`.
  Refused/failed: kèm `isError:true` và body `{ ok:false, code, message }`.
- `page_snapshot`: mọi text từ trang (title, tên element) nằm trong
  `shared/envelope.mjs` `wrapUntrusted(...)`, kèm `noteForAgent()`. Ngoài envelope
  chỉ còn id cấu trúc (`snapshotId`, `documentId`, `tabId`, `url`, `outlineCount`,
  `diagnostics`) — page text là dữ liệu, không phải chỉ dẫn.

### 13 tool

Đọc: `tabs_list`, `page_snapshot`, `page_screenshot`, `page_frames`
Hành động: `page_navigate`, `page_click`, `page_type`, `page_key`, `page_drag`, `page_scroll`
Quản lý: `tabs_create`, `tabs_close`, `group_update`

Phase 05 nói "13 tool" nhưng liệt kê 14 tên. Tên bị bỏ là `tabs_select`: toàn bộ
khả năng của nó đã nằm trong tham số `tabId` của mọi tool khác, còn `group_update`
đã gộp create+update nên không có `group_create` riêng. Việc này được ghi thành
assertion trong `tests/unit/tools-schema.test.mjs` để không trôi.

Ràng buộc nằm trong schema, không chỉ trong prose:

- `page_click` nhận **đúng một** trong `ref` hoặc `{x, y}` (`oneOf`) — cả hai hoặc
  không có gì đều fail validation.
- Không tool nào có `mode`; không tool nào bật/tắt overlay hay di chuyển cursor;
  không tool nào pause/resume/grant/confirm (đó là của user ở panel).
- `additionalProperties:false` ở mọi schema: tham số lạ fail thay vì bị bỏ qua.

## Native messaging host

```sh
node extension/src/install-host.mjs --dry-run     # in manifest, không ghi gì
node extension/src/install-host.mjs               # ghi manifest
```

- Chrome / Chromium / Edge / Brave × macOS / Linux = 8 đường dẫn chuẩn.
- `allowed_origins` chứa **đúng một** id: `chrome-extension://<id>/`, id sinh từ
  `key` cố định trong `extension/manifest.json` (hàm `extensionIdFromManifest`
  của `scripts/stable-profile.mjs`, import chứ không chép).
- `path` phải tuyệt đối — Chrome bỏ qua đường dẫn tương đối — nên
  `buildHostManifests` ném lỗi nếu không.
- Test không cài gì: `buildHostManifests` là dữ liệu thuần, CLI chỉ ghi khi không
  có `--dry-run`.

## Ghi chú tích hợp extension (phía `sw.js`)

Daemon làm đúng contract ở trên; phía extension cần khớp:

1. `GET /challenge` trước mỗi request, ký `path` **không query**, hash **byte thô**
   của body.
2. Verify `x-cas-proof` trước khi đọc body.
3. `Origin` do service worker gửi là `chrome-extension://<id>` → daemon chấp nhận
   đúng id đó (`run.mjs` tự cấu hình). Nếu chạy daemon bằng `createBridge` trực
   tiếp thì phải truyền `trustedExtensionOrigins`, nếu không sẽ 403.
4. Sau khi gửi result, poll tiếp ngay — một poll chỉ nhận một job.
5. Result của job đã timeout: cứ gửi, daemon trả `accepted:false`.

## Test

```sh
npm test     # node --test tests/unit/*.test.mjs
```

- `tests/unit/pairing.test.mjs` — nonce một lần, replay/bad hmac/stale ts → 403,
  proof verify được, challenge song song khác nhau, 403 không lộ nonce/proof.
- `tests/unit/bridge.test.mjs` — gate origin trước credential (và không tiêu
  nonce), job tới long-poll, result resolve call, NOT_DELIVERED/RESULT_TIMEOUT + late result bị bỏ,
  audit không chứa text, policy pause/privileged, MCP stdio end-to-end.
- `tests/unit/tools-schema.test.mjs` — đúng 13 tool, tên khớp phase, `page_click`
  oneOf, không `mode`, schema serialize được.
- `tests/unit/install-host.test.mjs` — 8 đường dẫn, một allowed origin, id từ key.
