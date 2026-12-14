---
phase: 07
name: daemon-hardening
title: Daemon — nhiều client, pairing, attach, audit, giao thức MCP
priority: P2
status: done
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

## Kết quả (2026-12-14)

- Nhiều client: mỗi process MCP có `clientId`, gửi kèm mọi call; job mang `clientId` tới extension,
  `tabs.runAsClient` đặt ngữ cảnh khi chạy job. Tab do client nào mở thì client khác không đóng,
  đổi group, zoom hay resize được (`TAB_NOT_OWNED`). Audit ghi `clientId`, `jobId`, `tabId`.
- D5: process MCP không giữ bridge khi chạy cài đặt thật; nó attach vào daemon `--serve` và tự
  khởi động daemon đó nếu chưa có (đã thử thật trong HOME tạm: daemon nền lên, client attach).
  Đặt `AGENT_SHELL_PORT` thì giữ bridge trong process như cũ (test), `CAS_SHARED_DAEMON=1` bật lại.
- Pairing: kho nonce đầy thì `/challenge` trả 429, không đẩy nonce cũ; header và nonce kiểm trước khi
  đọc body; body `/call` tối đa 1 MiB.
- Attach: `/challenge` kèm `x-cas-challenge-proof`; client kiểm trước khi gửi body đã ký và kiểm
  `x-cas-proof` của câu trả lời; sai thì `BAD_PROOF`, `mayHaveRun:false`.
- Audit: HMAC với khoá riêng mỗi lần cài (`audit-key`), bỏ `text/password/promptText/username` khỏi
  phần băm, ghi cả từ chối ở tầng MCP, xoay vòng 5 MB × 3.
- MCP: thương lượng `2025-11-25`/`2025-06-18`/`2024-11-05`; từ `2025-11-25` sai schema là `isError`;
  request trước `initialize` (trừ ping) bị từ chối.
- Gate: `tests/unit/daemon-hardening.test.mjs` (6 test cho gate 1–6), `G-Guards 8` (e2e, tab của
  client khác). Unit 117/117.
- **Lệch so với plan:** target vẫn dùng chung cho mọi client (chỉ quyền sở hữu và audit theo client);
  panel chưa tách group theo client. Không ghi origin vào audit (daemon không biết origin của tab).
  Nonce giữ dạng có trạng thái, từ chối khi đầy, thay vì nonce không trạng thái: không đổi giao thức
  với extension.
- **Chuyển đổi:** daemon đang chạy từ bản cũ không gửi `x-cas-challenge-proof`, nên client mới
  attach vào nó nhận `BAD_PROOF` với hướng dẫn dừng daemon cũ. Sau khi cập nhật cần khởi động lại
  daemon một lần.

