---
plan: tools-audit-fixes
slug: 261214-1037-tools-audit-fixes
status: in-progress
created: 2026-12-14
project: browser-agent-shell
mode: auto
phases: 7
authority: plan.md là mục lục; phase files là thẩm quyền thi hành; ba báo cáo audit là nguồn bằng chứng
source:
  - plans/reports/audit-261214-1017-read-tools.md (R-1 … R-23)
  - plans/reports/audit-261214-1017-input-tools.md (I-1 … I-28)
  - plans/reports/audit-261214-1017-tabs-and-plumbing.md (P-1 … P-19)
---

# Plan: sửa và nâng cấp toàn bộ tool sau audit 2026-12-14

Ba agent audit độc lập đọc toàn bộ 36 tool và lớp nền (daemon, bridge, MCP server, envelope,
policy, lease). Kết quả gồm 70 phát hiện, 5 P0. Phần lớn P0 và P1 đã được chứng minh bằng script
chạy thật. Hai P0 đã được kiểm lại bằng tay trong code: P-1 (`daemon/bridge.mjs:260`) và R-1/P-2
(`daemon/mcp/server.mjs`, không có content `image`). Sau khi gộp các phát hiện trùng nhau còn
khoảng 62 việc. Mã phát hiện (R-n, I-n, P-n) trỏ về báo cáo gốc, nơi có file:line, kịch bản lỗi và
test đề xuất. Phase file không chép lại bằng chứng.

## 1. Năm lỗi P0

| Mã | Lỗi | Phase |
| --- | --- | --- |
| P-1 = R-10 = I-8 | Timeout 30 s tính từ lúc vào hàng đợi, kể cả lúc đang chạy. Báo "No extension polled" dù job đã chạy, nên agent gọi lại và hành động (gửi form, gửi tin) có thể chạy hai lần | 01 |
| I-1 | `page_type` qua ref của `<label>` gõ được vào ô mật khẩu | 02 |
| I-2 | Enter không submit, không xuống dòng, nhưng vẫn báo `submitted:true` | 02 |
| R-1 = P-2 | Screenshot và PDF trả base64 dạng text: agent không xem được ảnh, output vượt giới hạn | 03 |

## 2. Nguyên tắc

1. **Mỗi lỗi có gate trước khi sửa.** Viết test, thấy nó đỏ trên code hiện tại, rồi mới sửa. Đây
   là cách đã dùng cho `page_get_text`: 6 gate mới đều đỏ trên code cũ.
2. **Gom quy tắc về một chỗ.** Nhiều lỗi sinh ra từ việc cùng một quy tắc được chép ở nhiều nơi
   rồi lệch nhau: tên element (4 chỗ), facts nhạy cảm (2 chỗ), guard pause/grant (rải theo từng
   handler). Phase 02, 04 và 05 sửa tận gốc bằng một hàm hoặc một bảng dùng chung.
3. **Không đổi quyết định của chủ dự án mà không hỏi.** `submitConfirm:'never'` và
   `originAutoAllow:true` được giữ nguyên. Chỉ sửa tài liệu và mô tả tool cho đúng.
4. **Kết quả phải trung thực.** Không tool nào được báo thành công khi chưa có bằng chứng. Đó là
   tinh thần của gate `G-Truthful` hiện có.
5. Chạy `npm test`, gate của phase và `npm run test:gates` trước mỗi commit. Mỗi phase là một hoặc
   vài commit gọn.

## 3. Phase map

| Phase | Nội dung | Phát hiện chính | Ưu tiên | Phụ thuộc |
| --- | --- | --- | --- | --- |
| [01](phase-01-job-lifecycle.md) | Vòng đời job: deadline theo tool, ack, huỷ | P-1, R-10, I-8, P-10, I-27, R-22 | **P0** | — |
| [02](phase-02-input-truth-and-safety.md) | Tool nhập liệu: kiểm tra focus, phím, lease, facts nhạy cảm | I-1, I-2, I-5, I-9, I-10, I-11, I-12, I-20, I-21, R-9 | **P0** | — |
| [03](phase-03-mcp-output-and-envelope.md) | Kết quả MCP đúng kiểu, envelope cho mọi chuỗi của trang, schema | R-1, R-3, R-7, P-3, R-17, R-18, R-23, P-17 | **P0** | — |
| [04](phase-04-element-model.md) | Mô hình element dùng chung: tên, role, shadow DOM, iframe, thứ tự | R-4, R-5, R-6, R-15, R-16, R-21, I-6, I-7, I-18 | P1 | 02 |
| [05](phase-05-guards-and-ownership.md) | Guard tập trung: pause, grant, quyền sở hữu, target, phạm vi tab | P-4, P-5, P-6, P-7, P-8, P-11, P-12, P-16, P-19, R-19, I-14, I-15, I-16, I-26 | P1 | 01 |
| [06](phase-06-per-tool-fixes.md) | Lỗi riêng từng tool | R-2, R-8, R-11, R-12, R-13, R-14, R-20, I-3, I-4, I-13, I-17, I-19, I-22, I-23, I-24, I-28, P-18 | P1–P2 | 03, 04 |
| [07](phase-07-daemon-hardening.md) | Daemon: nhiều client, pairing, attach, audit, giao thức MCP | P-9, P-13, P-14, P-15, I-25 | P2 | 01, 05 |

Phase 01, 02 và 03 độc lập với nhau, làm song song được vì sở hữu file khác nhau. Riêng `sw.js`
bị nhiều phase chạm, nên phase nào sửa `sw.js` thì merge tuần tự.

Đường găng: `01 → 05 → 07`. Ba P0 của phase 01–03 nên ra bản phát hành sớm (0.0.11) trước khi làm
04–07.

## 4. Quyết định cần chủ dự án chốt

Mỗi dòng có đề xuất mặc định. Phase liên quan dùng đề xuất này nếu không có chỉ đạo khác.

| # | Câu hỏi | Đề xuất | Phase |
| --- | --- | --- | --- |
| D1 | Khi pause, tool chỉ đọc có chạy không? Docs/daemon nói có, extension đang chặn | **Cho chạy**, đúng như docs và daemon. Sửa extension | 05 |
| D2 | `page_get_text` gặp vùng `contenteditable` | **Đếm và báo** `skipped.editableRegions/editableChars`. Chưa thêm `includeEditable` | 06 |
| D3 | `page_wait_for` có thuộc nhóm tool thao tác không? | **Không**: bỏ khỏi `ACTION_TOOLS` | 02 |
| D4 | Tài liệu nói "luôn hỏi confirm", mặc định là `never` | **Sửa tài liệu và mô tả tool**, giữ mặc định. Kết quả có `confirmed:"skipped-by-policy"` | 05 |
| D5 | Process MCP qua stdio có được giữ bridge không? | **Không**: luôn attach vào daemon `--serve`, tự spawn nếu chưa có | 07 |
| D6 | Giữ tương thích client MCP 2024-11-05? | **Thương lượng phiên bản**: nhận 2024-11-05, 2025-06-18, 2025-11-25 | 07 |
| D7 | `page_type` nhận ref không phải ô nhập (label, wrapper)? | **Nhận, nhưng kiểm tra phần tử thật sự nhận focus** sau cú click. Không từ chối hẳn, để không hỏng các wrapper `role=textbox` | 02 |
| D8 | Bật confirm mặc định riêng cho `page_dialog` (accept) và `page_auth`? | **Không đổi mặc định** trong plan này; ghi nhận làm việc sau | — |

## 5. Ngoài phạm vi

- Đọc iframe khác origin (`Target.setAutoAttach`). Phase 04 chỉ chuẩn bị lớp hình học.
- Các tool mới như `page_network`, `format:"markdown"` cho `page_get_text`, find theo regex/fuzzy.
  Đây là ý tưởng nâng cấp trong báo cáo, sẽ làm plan riêng sau khi 7 phase này xong.
- Gộp bề mặt tool (`group_update` vào `tabs_create`, `zoom` + `resize_window` thành `tabs_view`).
  Đổi hợp đồng công khai nên cần chủ dự án duyệt riêng.

## 6. Tiêu chí nghiệm thu chung

1. Mọi phát hiện CONFIRMED trong ba báo cáo đều có gate. Gate đỏ trên commit `3a3aa96` và xanh sau
   khi sửa. Phát hiện PLAUSIBLE được chạy thử: tái hiện được thì sửa, không tái hiện được thì ghi lý
   do vào phase file.
2. `npm test` và `npm run test:gates` xanh sau từng phase.
3. Không còn chuỗi nào do trang kiểm soát đi tới agent ngoài envelope. Có unit test quét kết quả
   của mọi tool.
4. Không tool nào trả `ok:true`, `submitted:true` hay tương tự khi chưa có bằng chứng.
5. `docs/security-model.md`, README và mô tả tool khớp với hành vi và mặc định thật.
