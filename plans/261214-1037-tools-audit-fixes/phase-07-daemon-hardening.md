---
phase: 07
name: daemon-hardening
title: Daemon — nhiều client, pairing, attach, audit, giao thức MCP
priority: P2
depends_on: [01, 05]
files_owned:
  - daemon/run.mjs, bridge.mjs, attach.mjs, pairing.mjs, audit.mjs, session.mjs
  - daemon/mcp/server.mjs (initialize, clientId)
  - extension/src/tabs.js (ownership theo clientId)
  - tests/unit/bridge.test.mjs, pairing*.test.mjs, audit*.test.mjs
  - docs/security-model.md, daemon/README.md
findings: [P-9, P-13, P-14, P-15, I-25]
decisions: [D5, D6]
---

# Phase 07 — Làm cứng daemon

## Yêu cầu

### A. Nhiều client (P-9, D5)

- Mỗi process MCP sinh `clientId` lúc `initialize` và gửi kèm mọi `/call`. Job mang `clientId`.
- Quyền sở hữu tab, target và audit đều theo `clientId`. Một client không đóng được tab của client
  khác (`TAB_NOT_OWNED`). Panel hiện tab group theo từng client (màu hoặc tên).
- Process stdio **không** sở hữu bridge (D5): luôn attach vào daemon `--serve`, và tự spawn daemon
  đó nếu chưa có. Một client thoát không còn làm huỷ job của client khác.

### B. Pairing (P-13)

- Kho nonce đầy thì từ chối cấp thêm (429), không đẩy nonce cũ ra. Hoặc chuyển sang nonce không
  trạng thái: `ts || HMAC(secret, ts || rand)` kèm bộ lọc chống replay ngắn hạn. Đề xuất cách sau.
- Kiểm tra header và nonce **trước** khi đọc body. Giới hạn body của `/call` (ví dụ 1 MiB), nhỏ hơn
  nhiều so với `/jobs/:id/result`.

### C. Attach xác minh daemon (P-14)

- `/challenge` trả kèm `x-cas-proof`. Client attach kiểm proof trước khi gửi body đã ký, giống
  extension đang làm (`bridge-client.mjs:133`). Proof sai thì trả `BAD_PROOF`, không gửi args (có
  thể chứa password của `page_auth`).

### D. Audit (P-15, I-25)

- `argsHash` dùng `HMAC(auditKey, canonical)` với khoá riêng mỗi lần cài, lưu trong
  `~/.browser-agent-shell`. Không băm `text`, `password`, `promptText`.
- Ghi audit cả khi tầng MCP từ chối (`BAD_ARGS`). Thêm `tabId`, origin, `clientId`, `jobId`.
- Xoay vòng file theo kích thước (ví dụ 5 MB × 3 file).

### E. Giao thức MCP (D6)

- Thương lượng phiên bản: nhận `2024-11-05`, `2025-06-18`, `2025-11-25`; trả phiên bản cao nhất
  cả hai cùng hỗ trợ.
- Từ `2025-11-25`: lỗi validate input trả `isError` để model tự sửa thay cho `-32602`.
- Chỉ xử lý request sau khi đã `initialize`.

## Gate

1. Unit: hai bridge attach với `clientId` khác nhau; `tabs_close` tab của client kia trả
   `TAB_NOT_OWNED` (P-9).
2. Unit: client A thoát thì job đang chạy của client B vẫn hoàn tất (P-9).
3. Unit: lấy nonce, flood 300 lần `/challenge`, request đã ký vẫn nhận 200 (P-13).
4. Unit: server giả trả 200 mà không có proof thì `callTool` trả `BAD_PROOF` và không gửi body
   (P-14).
5. Unit: `argsHash({text:'1234'})` khác `sha256(canonical).slice(0,16)`; bad args để lại một dòng
   audit `refused/BAD_ARGS` (P-15).
6. Unit: client gửi `protocolVersion:'2024-11-05'` vẫn `initialize` được; request trước
   `initialize` bị từ chối (D6).

## Rủi ro

- Đổi cách process stdio khởi động (D5) ảnh hưởng mọi người đang cài. Cần một đường chuyển đổi:
  process stdio phát hiện daemon cũ, attach nếu được, và in hướng dẫn nếu không.
- Nonce không trạng thái đổi giao thức pairing giữa extension và daemon. Cần bump phiên bản bridge
  và giữ tương thích một bản phát hành.
