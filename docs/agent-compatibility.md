# Chạy với agent nào?

Câu hỏi: extension này có dùng được với **mọi** AI agent không, hay chỉ với một client?

Trả lời ngắn: **ở tầng giao thức thì có; ở tầng an toàn thì phụ thuộc client.** Dưới đây là
phần nào thật sự độc lập, phần nào không, và cái gì còn thiếu nếu muốn nói "mọi agent" mà không
kèm điều kiện.

## 1. Đã độc lập với client — kiểm bằng lệnh

```sh
grep -rinE "codewhale|claude|anthropic|openai|gpt|deepseek|gemini" daemon/ shared/ extension/src/
```

Kết quả: **không có** tham chiếu nào tới một client cụ thể trong code chạy. Dòng duy nhất tìm thấy
là comment trong `extension/src/sensitive.js` ghi nguồn của vài quy tắc nhận diện field nhạy cảm.

Những thứ dưới đây không biết gì về agent nào đang gọi:

| Tầng | Cơ chế | Vì sao độc lập |
| --- | --- | --- |
| Transport | MCP stdio, JSON-RPC 2.0, newline-delimited | Đây là transport chuẩn của MCP, không phải giao thức riêng |
| Handshake | `initialize` → `protocolVersion`, `capabilities.tools`, `serverInfo` | Đúng spec MCP, không thêm trường riêng |
| Tool surface | 13 tool, JSON Schema draft-07, có `annotations` (`readOnlyHint`, `destructiveHint`) | Agent đọc schema để biết tool làm gì và có phá huỷ hay không |
| Kết quả | `content: [{type:'text', text: JSON.stringify(...)}]`, lỗi kèm `isError: true` | Định dạng MCP tiêu chuẩn |
| Panel / overlay | Nằm trong extension, nói chuyện với service worker | Không đi qua agent |
| Audit | JSONL, chỉ hash args | Ghi ở daemon, không phụ thuộc client |

Bằng chứng mạnh nhất: `tests/e2e/mcp.spec.mjs` không dùng SDK của ai cả. Nó spawn daemon rồi gửi
JSON-RPC thô qua stdin — đúng những gì một MCP client bất kỳ làm. 10/10 test xanh.

## 2. Phụ thuộc client — và đây là chỗ phải nói thẳng

### 2.1 Cổng duyệt nằm ở client, không ở extension

Lý do tách daemon (README §4.2) là: tool đi qua MCP thì được hưởng **permission profile + approval
prompt của agent**; tool do extension tự đăng ký thì mang `ApprovalRequirement::Auto` và bỏ qua mọi
bước duyệt.

Hệ quả: nếu agent **không có** lớp duyệt, mọi action chạy ngay. Extension không có bước "hỏi user
trước khi click" riêng — nó chỉ có: từ chối field nhạy cảm, confirm khi submit, grant theo origin,
lease, và Pause.

Nghĩa là mức an toàn thực tế = **min(cơ chế của extension, lớp duyệt của client)**. Với agent có
approval tốt thì rất chặt; với agent không có thì các lớp ở trên vẫn giữ, nhưng "agent muốn click
20 lần vào nút Delete" sẽ không có ai hỏi.

Đây là lựa chọn kiến trúc, không phải thiếu sót — nhưng nếu mục tiêu là "mọi agent đều an toàn như
nhau" thì phải thêm một lớp confirm **ở daemon**, độc lập client. Hiện chưa có.

### 2.2 Pause giờ đã tới daemon (vừa sửa)

Trước lần kiểm này, `policy.setPaused()` chỉ được gọi từ test: panel bấm Pause thì extension chặn,
nhưng daemon vẫn cho action đi qua. Claim "kill switch ở daemon" trong tài liệu là **sai với code**.

Đã sửa: extension gọi `POST /control/pause` (ký HMAC như mọi request khác) mỗi lần pause/resume;
daemon từ chối action tool. Test `tests/e2e/mcp.spec.mjs` "the panel Pause reaches the daemon" kiểm
đúng điều này, gồm cả việc read tool vẫn chạy khi paused và action chạy lại sau Resume.

Giới hạn còn lại, nói rõ: đây **không phải dead-man switch**. Nếu extension bị treo *trước khi*
kịp gửi tín hiệu, daemon giữ trạng thái cuối nó biết. Muốn chắc hơn thì phải đổi sang thiết kế
heartbeat: daemon mặc định chặn, chỉ mở khi extension chứng minh còn sống.

### 2.3 `protocolVersion` không được đối chiếu

Server luôn trả `2025-06-18`, bất kể client xin bản nào. Đúng chữ của spec (client tự quyết định có
tiếp hay không), nhưng không thân thiện: client chỉ nói `2024-11-05` sẽ thấy một version nó không
biết. Vì bề mặt chỉ có `tools` — thứ tồn tại từ `2024-11-05` — nên echo lại version client xin là
an toàn và tăng tương thích. Chưa làm; đây là việc nhỏ, rõ ràng.

### 2.4 Secret phải bơm thủ công

`daemon/native-host.mjs` chưa tồn tại, nên chưa có đường tự động đưa secret sang extension. Hiện
test bơm vào `chrome.storage.local['bridge.secret']`. Với "mọi agent" thì đây là bước cài đặt chung,
không phải vấn đề riêng của client nào — nhưng nó là ma sát thật cho người dùng mới.

### 2.5 Tên tool khác Claude in Chrome

Claude dùng `computer.click`, `read_page`, `find`, `get_page_text`. Repo này dùng `page_click`,
`page_snapshot`, và **chưa có** `find` / `get_page_text` (xem
`docs/parity-with-claude-in-chrome.md`). Agent nào đã quen bộ tool của Claude sẽ phải học lại tên.
Không phải lỗi, nhưng nếu mục tiêu là "agent nào cũng dùng được ngay" thì đó là ma sát.

## 3. Nếu muốn nói "mọi agent" không kèm điều kiện

Theo thứ tự đáng làm:

| # | Việc | Vì sao |
| --- | --- | --- |
| 1 | Confirm ở daemon cho action phá huỷ, không dựa vào client | Xoá khoảng cách an toàn giữa các client |
| 2 | Echo `protocolVersion` client xin nếu nằm trong tập hỗ trợ | Tương thích client cũ, sửa rất rẻ |
| 3 | `daemon/native-host.mjs` | Bỏ bước bơm secret thủ công |
| 4 | `find`, `get_page_text`, `read_console_messages` | Giảm ma sát khi agent quen bộ tool khác |
| 5 | Dead-man switch (heartbeat) thay cho pause một chiều | Pause đúng nghĩa kể cả khi extension treo |

## 4. Tóm lại

- **Giao thức: độc lập.** Không có code nào biết client là ai; test chứng minh bằng JSON-RPC thô.
- **An toàn: phụ thuộc client** ở đúng một điểm — lớp duyệt. Đó là hệ quả có chủ đích của việc tách
  daemon, và là chỗ duy nhất mà "mọi agent" không còn đúng nếu không thêm lớp confirm ở daemon.
- **Vận hành: gần độc lập.** Pause đã tới được daemon; secret và native host thì chưa tự động.
