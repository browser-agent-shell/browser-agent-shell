---
phase: 01
name: job-lifecycle
title: Vòng đời job — deadline theo tool, ack khi bắt đầu chạy, huỷ được
status: done
priority: P0
depends_on: []
files_owned:
  - daemon/bridge.mjs
  - daemon/mcp/server.mjs (chỉ phần toolCall/cancel)
  - daemon/attach.mjs
  - extension/src/bridge-client.mjs
  - shared/mcp-tools.mjs (chỉ thêm metadata deadline cho từng tool)
  - tests/unit/bridge.test.mjs
findings: [P-1, R-10, I-8, P-10, I-27, R-22]
---

# Phase 01 — Vòng đời job

## Vấn đề

Timer 30 s được đặt lúc enqueue (`daemon/bridge.mjs:260`) và chỉ bị xoá khi `settle`. Hệ quả:

- Tool được phép chạy lâu hơn 30 s luôn báo TIMEOUT: `page_download` tới 120 s, `page_auth` tới
  60 s, `page_wait_for idle` có thể tới 2 × `timeoutMs`, chờ người dùng confirm mất 30 s.
- Message luôn là "No extension polled the job", kể cả khi job đã được giao và đang chạy. Agent
  hiểu là job chưa chạy và gọi lại, nên hành động có tác dụng phụ chạy hai lần.
- Job xếp sau một job chậm cũng bị tính cả thời gian chờ của job trước.
- `notifications/cancelled` bị nuốt (`server.mjs:220`), nên người dùng huỷ cũng không có tác dụng.

## Yêu cầu

1. **Hai loại deadline.**
   - *Delivery*: job chưa được giao trong `deliveryTimeoutMs` (mặc định 10 s) thì trả
     `NOT_DELIVERED`. Kết quả này bảo đảm job chưa chạy, agent gọi lại an toàn.
   - *Execution*: tính từ `deliveredAt`, bằng `execBudget(tool, args)` cộng 5 s biên. Hết hạn thì
     trả `RESULT_TIMEOUT` kèm `mayHaveRun: true` và `jobId`. Message ghi rõ "the action may still
     complete; do not retry blindly".
2. **`execBudget` lấy từ metadata của tool** trong `shared/mcp-tools.mjs`: ví dụ
   `deadline: { arg: 'timeoutMs', default: 30000, extra: 'confirm' }`. Tool có bước confirm cộng
   thêm `CONFIRM_TIMEOUT_MS`. `page_drag` lấy `points × stepDelayMs`, có trần (cũng là giới hạn
   schema mới). `page_batch` lấy `timeoutMs` của chính nó.
3. **Ack khi bắt đầu chạy.** Extension gửi `POST /jobs/:id/ack` ngay khi nhận job (đã ký như
   result). Daemon đặt `deliveredAt` theo ack, không theo lúc poll trả về. Cách này phân biệt được
   "đã lấy nhưng worker chết trước khi chạy".
4. **Huỷ.** `server.mjs` giữ map `requestId → AbortController` và truyền `signal` vào `callTool`.
   Khi nhận `notifications/cancelled`: job chưa giao thì gỡ khỏi queue (`ABORTED`), job đã giao thì
   gửi cờ huỷ cho extension ở lần poll kế tiếp. Theo spec, không gửi response cho request đã huỷ.
5. **`page_wait_for idle`**: chạy chờ mạng và chờ DOM song song, chung một hạn chót. Bỏ qua
   request sống lâu (EventSource, long-poll quá 10 s) và báo `ignoredLongLived` (R-22).
6. **`page_batch`** truyền deadline còn lại xuống từng bước, và trả `result` gọn của từng bước
   thay cho `{index, ok:true}` (I-27).
7. **Attach client** (`daemon/attach.mjs`): lỗi mạng trả `{ ok:false, code:'BRIDGE_UNREACHABLE' }`
   thay vì ném lỗi, để MCP trả tool error có code thay cho `-32603`.

## Gate (`tests/unit/bridge.test.mjs`, thêm mới)

1. Job đã được ack, chạy 31 s với `timeoutMs: 60000` vẫn nhận được kết quả.
2. Job đã ack mà extension im lặng quá deadline thì trả `RESULT_TIMEOUT`, `mayHaveRun:true`, và
   message không chứa "No extension polled".
3. Job không ai poll thì trả `NOT_DELIVERED` sau `deliveryTimeoutMs`.
4. Job thứ hai xếp sau một job chậm không bị tính thời gian chờ của job đầu.
5. Gửi `notifications/cancelled` trước khi poll: job `ABORTED`, extension không bao giờ nhận job đó.
6. Attach vào port chết: `tools/call` trả `isError` với code `BRIDGE_UNREACHABLE`.
7. E2E `wait.spec`: `kind:"idle", timeoutMs:5000` trên trang có SSE xong trong khoảng 5,5 s.

## Rủi ro

- Extension cũ không gửi ack. Daemon cần fallback: chưa có ack thì coi lúc poll trả job là
  `deliveredAt`. Gỡ fallback sau một bản phát hành.
- Đổi code lỗi TIMEOUT thành hai code mới là thay đổi hợp đồng. Ghi vào CHANGELOG và mô tả lỗi
  trong README.

## Kết quả (2026-12-14)

- Hai deadline: giao job (`NOT_DELIVERED`, `mayHaveRun:false`, gọi lại an toàn) và chạy job
  (`RESULT_TIMEOUT`, `mayHaveRun:true`, kèm `jobId` và `started`). Ngân sách chạy theo tool:
  `execBudgetMs` trong `daemon/bridge.mjs`.
- Extension gửi `POST /jobs/:id/ack` khi bắt đầu chạy. `notifications/cancelled` bỏ job chưa giao
  và không trả lời request đã huỷ. Attach không bao giờ throw: lỗi mạng thành `BRIDGE_UNREACHABLE`.
- `page_wait_for` idle: chạy song song với điều kiện trong trang, bỏ qua EventSource và request mở
  quá 10 s (`ignoredLongLived`). `page_batch` trả bằng chứng của từng bước.
- Gate: `tests/unit/bridge.test.mjs` (24/24), `G-Wait-Idle` trong `wait.spec` (đỏ trên code cũ).
- **Lệch so với plan:** chưa gửi tín hiệu huỷ tới job **đang chạy**. Việc này cần điểm kiểm tra huỷ
  trong từng tool. Job đang chạy vẫn chạy hết, nhưng agent không nhận câu trả lời của request đã huỷ.
