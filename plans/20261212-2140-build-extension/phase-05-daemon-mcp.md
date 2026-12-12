---
phase: 05
name: daemon-mcp
title: Daemon + MCP server + pairing
depends_on: [01]
blocks: [06, 07]
parallel_with: [04]
files_owned:
  - daemon/mcp/server.mjs
  - daemon/bridge.mjs
  - daemon/pairing.mjs
  - daemon/policy.mjs
  - daemon/audit.mjs
  - extension/src/install-host.mjs
  - tests/unit/pairing.test.mjs
  - tests/e2e/mcp.spec.mjs
gate: MCP tools gọi được end-to-end
---

# Phase 05 — Daemon + MCP + pairing

## Mục tiêu

Agent (MCP client bất kỳ) gọi được tool, và mọi tool đi qua **permission profile + approval prompt**
của agent chứ không bypass.

## Vì sao tách daemon

Tool do extension đăng ký trực tiếp với runtime mang `ApprovalRequirement::Auto` → **bỏ qua mọi bước
duyệt**. Tool đến qua MCP thì đi qua policy của agent. Đây là lý do kiến trúc, không phải sở thích.

## Phạm vi

Có:
- MCP server stdio, 13 tool.
- Bridge loopback + SSE.
- Pairing HMAC, không có token trong browser.
- Audit log.
- Native messaging host installer.

Không có:
- Panel UI (phase 06).
- Grant per-origin và confirm submit (phase 07) — nhưng policy hook phải có sẵn chỗ.

## Task

### T05.1 — Tool schema

13 tool, đặt tên theo ý định:

**Đọc:** `tabs_list`, `tabs_select`, `page_snapshot`, `page_screenshot`, `page_frames`
**Hành động:** `page_navigate`, `page_click`, `page_type`, `page_key`, `page_drag`, `page_scroll`
**Quản lý:** `tabs_create`, `tabs_close`, `group_update`

Ràng buộc schema:

- `page_click` nhận **hoặc** `ref` **hoặc** `{x, y}`, không nhận cả hai. Không có tham số `mode` —
  overlay tự chọn chế độ theo loại action (phase 03 T03.5).
- `page_type` từ chối nếu target khớp `isSensitive` (phase 02) — trả lỗi, không âm thầm bỏ.
- `tabs_close` chỉ chấp nhận tab `owned: true`.
- Không tool nào cho phép bật/tắt overlay hay di chuyển con trỏ trực tiếp.

### T05.2 — Bridge

- Chỉ bind `127.0.0.1`, cổng mặc định 8899 (env `AGENT_SHELL_PORT`).
- Từ chối request có `Origin` web hoặc `Host` không khớp loopback — **trước** khi xét credential
  (chống DNS rebinding).
- SSE cho chiều extension → daemon, POST cho chiều ngược lại.

### T05.3 — Pairing

```
extension → GET  /challenge          → { nonce }
extension → POST /call {nonce, hmac, payload}
daemon    → 200 {hmacProof, result}
```

Panel **không chạy gì** cho tới khi nhận `hmacProof` hợp lệ. Token không bao giờ vào browser.
Test: `tests/unit/pairing.test.mjs` — nonce dùng một lần, sai hmac bị từ chối, replay bị từ chối,
kẻ chiếm cổng khi không có session không học được gì tái dùng được.

### T05.4 — Audit

`daemon/audit.mjs` ghi JSONL: `{ at, tabId, origin, tool, argsHash, outcome: 'ok'|'refused'|'aborted'|
'error', ms }`. Không ghi nội dung field nhạy cảm, không ghi text user gõ.

### T05.5 — Native messaging host

`extension/src/install-host.mjs` sinh manifest cho Chrome/Chromium/Edge/Brave, `allowed_origins` chỉ
chứa extension ID (dùng `key` cố định trong manifest để ID không đổi).

## Verification

```sh
npm run test -- pairing
npm run test:e2e -- mcp
```

`mcp.spec.mjs`:
- Khởi động daemon, kết nối như MCP client
- `tools/list` trả đúng 13 tool, schema khớp T05.1
- `tabs_list` → `page_snapshot` → `page_click` chạy được trên trang test
- `tabs_close` trên tab không owned → lỗi, không đóng
- `page_click` với cả `ref` và `{x,y}` → lỗi schema
- Gửi request với `Origin: https://evil.example` → 403 trước khi xét token

## Done criteria

- [ ] 13 tool xuất hiện qua `tools/list`, schema đúng
- [ ] Pairing: nonce một lần, replay bị từ chối
- [ ] Bridge từ chối `Origin` lạ trước khi xét credential
- [ ] Audit ghi đủ, không có nội dung nhạy cảm
- [ ] Native host cài được, `allowed_origins` chỉ 1 extension ID
- [ ] Không tool nào bypass được approval của agent

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| Port bị chiếm bởi process lạ | HMAC proof bắt buộc; không có proof thì panel không chạy |
| Nhiều session Codewhale cùng bật plugin | Session đầu giữ port; session sau forward; test 2 daemon |
| Agent tự gọi tool ngoài ý user | Policy của agent vẫn áp; daemon không nới |

## Bàn giao

Phase 06 (panel) nói chuyện qua bridge này. Phase 07 cắm policy vào `daemon/policy.mjs`.
