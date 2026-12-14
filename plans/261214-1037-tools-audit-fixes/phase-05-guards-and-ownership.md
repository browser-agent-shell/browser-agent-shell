---
phase: 05
name: guards-and-ownership
title: Guard tập trung — pause, grant, quyền sở hữu, target, phạm vi tab
priority: P1
status: done
depends_on: [01]
files_owned:
  - extension/src/sw.js (leasedTool, action, tab/window handlers, onMessage)
  - extension/src/tabs.js, groups.js, lease.js, policy.js
  - extension/src/session-store.js (mới)
  - daemon/policy.mjs, daemon/bridge.mjs (chỉ phần pause trong poll)
  - shared/mcp-tools.mjs (bảng guard, mô tả liên quan confirm)
  - docs/security-model.md, README.md
  - tests/e2e/policy.spec.mjs, lease.spec.mjs, ownership/tabs e2e, tests/unit/policy*.test.mjs
findings: [P-4, P-5, P-6, P-7, P-8, P-11, P-12, P-16, P-19, R-19, I-14, I-15, I-16, I-26]
decisions: [D1, D4]
---

# Phase 05 — Guard tập trung

## Vấn đề gốc

Mỗi handler tự nhớ gọi `action()` để kiểm pause, grant và attach. Handler nào quên thì guard
không có. Hiện có ít nhất 8 tool như vậy: `tabs_close`, `group_update`, `zoom`, `resize_window`,
`update_plan`, `page_frames`, `page_cursor_position` và phần click của download/upload.

## Yêu cầu

### A. Bảng guard khai báo (P-5, P-6, R-19)

- Mỗi tool trong `shared/mcp-tools.mjs` khai báo
  `guards: { pause, grant, ownership: 'owned'|'owned-or-target'|'none', attach }`.
- `leasedTool` đọc bảng này và áp guard **trước** khi gọi handler. Handler không tự kiểm nữa.
- Unit test: mọi tool có `group !== 'read'` đều có `pause: true`; mọi tool tác động lên tab, nhóm
  hay cửa sổ đều có `ownership` khác `none`.
- Chính sách pause theo D1: tool chỉ đọc được chạy khi pause, tool thao tác bị từ chối. Sửa
  `action()` cho khớp với daemon và docs.

### B. Pause bền (P-5, P-8)

- Extension gửi cờ `paused` trong mỗi poll đã ký. Daemon luôn lấy theo cờ đó, nên daemon khởi
  động lại không làm mất pause.
- Daemon mới khởi động ở trạng thái **paused cho tới khi nhận poll đầu tiên** (dead-man).
- Khi Pause, huỷ các job còn trong queue với code `PAUSED`.
- Tách `chrome.storage.session` thành các key riêng (`cas.lease`, `cas.owned`, `cas.groups`,
  `cas.target`, `cas.plan`) trong một module `session-store.js`, có mutex dạng promise chain.
  Chặn `pollOnce` cho tới khi `boot()` restore xong.

### C. Tài sản của người dùng (P-6)

- `group_update` chỉ áp cho nhóm do agent tạo (có trong `state.groups`), ngoài ra trả
  `TAB_NOT_OWNED`.
- `zoom` gọi `chrome.tabs.setZoomSettings(id, { scope: 'per-tab' })` trước `setZoom`, và chỉ áp
  cho tab sở hữu hoặc target.
- `resize_window` chỉ áp cho cửa sổ mà mọi tab đều thuộc agent. Ngoài ra trả lỗi kèm gợi ý mở cửa
  sổ mới bằng `tabs_create`. Đưa cửa sổ về `state:'normal'` trước khi đổi, trả `requested`,
  `applied`, `matched` (P-18).

### D. Target và phạm vi tab (P-4, P-7, P-11)

- `tabs_create` đặt tab mới làm target. Không tự adopt tab người dùng đang xem làm target lúc
  boot; target chỉ đặt khi người dùng chọn trong panel hoặc agent tạo/focus tab sở hữu.
- Message NO_TARGET: "Pass tabId from tabs_list, or open one with tabs_create". Bỏ `tabs_select`.
- `tabs_list` thêm `scope: 'agent' | 'window' | 'all'`, mặc định `agent`. Tab không thuộc agent
  bị cắt query và fragment khỏi URL; tab ở origin chưa grant chỉ hiện domain. Thêm cờ `owned`,
  `granted`, `paused`, `dialogPending` cho từng tab.
- `tabs_create` và `page_auth` áp `privilegedUrlReason` và `requireGrant(originOf(url))`.

### E. Confirm và điều hướng (I-14, I-15, I-16, I-26, D4)

- Mô tả tool và `docs/security-model.md` sửa theo mặc định thật (D4): "asks when the person's
  policy requires it; the default policy runs without asking". Kết quả có
  `confirmed: 'asked'|'skipped-by-policy'|'approved-earlier'`.
- Khi policy bật confirm, bịt đường vòng:
  - Click theo toạ độ cũng phân loại bằng `isSubmitTarget` sau hitTest.
  - Phần click của download/upload đi qua cùng đường kiểm tra.
  - Args từng bước của batch được validate bằng `validateArgs`, bỏ `confirm` và `tabId`.
  - Batch đã duyệt thì không hỏi lại từng bước.
- `page_navigate` back/forward/reload kiểm tra grant của origin hiện tại, và của origin đích sau
  khi commit. Dùng chung code `PRIVILEGED_PAGE` với daemon.
- Gọi `forgetApprovals` trong `webNavigation.onCommitted` khi đổi origin, và khi đổi target.

### F. Lặt vặt

- Lệnh panel (`grant`, `set-policy`, `confirm`, `resume`, `select-target`, `adopt-active`) chỉ
  nhận từ trang của extension: `sender.id === chrome.runtime.id && !sender.tab` (P-16).
- Nhóm tab dọn theo `lastActiveAt`, không theo `createdAt`. Trả `settledTitle`. Xoá
  `ensureAgentGroup` không dùng (P-12).
- `resize_window`, `zoom`, `update_plan` ghi entry `logOk` như các tool khác. Sửa comment sai ở
  `tabs_focus` (P-19).

## Gate

1. Pause, khởi động lại bridge, rồi `tabs_close` một tab sở hữu: trả `PAUSED` (P-5).
2. Pause khi có job trong queue: job bị huỷ với `PAUSED` (P-5).
3. Khi pause: `page_snapshot` và `page_get_text` chạy, `page_click` bị từ chối (D1).
4. Tab người dùng trong nhóm "Work": `group_update` trả `TAB_NOT_OWNED`, title giữ nguyên (P-6).
5. Zoom một tab sở hữu không đổi `getZoom` của tab cùng origin do người dùng mở (P-6).
6. Sau `tabs_create`, `page_snapshot` không kèm tabId trả về tab vừa tạo (P-7).
7. Tab người dùng có `?token=abc`: `tabs_list` mặc định không chứa `token=abc` (P-4).
8. `tabs_create chrome://settings` trả `PRIVILEGED_PAGE` (P-11).
9. Unit (storage giả có độ trễ): `setPaused(true)` và `markOwned(7)` chạy song song, cả hai đều
   còn (P-8).
10. Content script gửi `{type:'resume'}`: bị từ chối (P-16).
11. Policy `always`: click toạ độ lên `<button>Pay</button>` hỏi confirm; batch có
    `confirm:false` vẫn hỏi đúng một lần (I-15).
12. Unit: mô tả tool không chứa "always asks" (I-14).

## Rủi ro

- Đổi target mặc định thay đổi trải nghiệm hiện tại: agent quen bỏ trống `tabId` trên tab người
  dùng đang xem. Mô tả `TAB_ID` và README phải nói rõ. Đây là thay đổi hợp đồng, ghi vào
  CHANGELOG.
- `tabs_list` mặc định `scope:'agent'` có thể làm agent "không thấy" tab người dùng muốn nó dùng.
  Message rỗng nên gợi ý `scope:'all'`.

## Kết quả (2026-12-14)

- Bảng guard `extension/src/guards.js` cho mọi tool (pause, grant, quyền sở hữu). `leasedTool` áp
  bảng trước khi chạy; tool không có dòng bị từ chối. Unit test đối chiếu bảng với danh sách tool và
  với `isReadTool` của daemon (D1: tool đọc chạy khi pause).
- Pause: daemon nhận trạng thái pause của extension qua header của mỗi lần poll và huỷ job đang
  chờ; pause nhả mọi phím/chuột đang giữ.
- Quyền sở hữu: `tabs_close` chỉ tab của agent; `group_update` chỉ group của agent; `zoom` theo tab;
  `resize_window` chỉ cửa sổ toàn tab của agent (`tabs_create newWindow`). Group mới được tạo trong
  cửa sổ của chính tab (trước đây Chrome kéo tab về cửa sổ đang focus).
- Target: boot không còn tự chọn tab đang xem; `tabs_create` đặt tab mới làm target; panel Group
  tự cập nhật theo `tabs.onUpdated`/`tabGroups.onUpdated` và hiện tên group.
- `tabs_list` có `scope` (mặc định agent), bỏ query/fragment ở tab không phải của agent, origin chưa
  grant chỉ hiện origin.
- Confirm (D4): mô tả tool và `docs/security-model.md` nói đúng mặc định; kết quả có `confirmed`.
  Click theo toạ độ, click trong download/upload và từng bước batch đi chung một đường confirm; bước
  batch không mang được `tabId`/`confirm`, và được validate theo schema của tool đó ở daemon.
  Approval bị quên khi đổi origin hoặc đổi target.
- Session state ghi qua `session-store.js` (một hàng đợi), unit test với ghi đồng thời.
- Lệnh panel chỉ nhận từ trang của extension (theo `sender.url`).
- Kèm theo: chính sách bảo mật `docs/privacy-policy.md`, sinh ra `extension/src/privacy.html`, link ở
  chân panel.
- Gate: `tests/e2e/guards.spec.mjs` (7 gate). Unit 110/110. Gates trước khi sửa test cũ: 148/157; 9
  test hỏng đều do thay đổi có chủ đích (tabs_list mặc định, boot không chọn tab, resize cửa sổ của
  người dùng, kiểm tra sender) và đã được sửa.
- **Lệch so với plan:** không làm "daemon paused cho tới poll đầu tiên" (extension tự chặn khi pause,
  daemon không chạy job khi không có poll). Session giữ một key với hàng đợi ghi thay vì tách key.
  Chưa có gate e2e cho content script gửi lệnh panel; phần chặn có trong code.

