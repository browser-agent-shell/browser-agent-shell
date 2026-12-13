---
phase: 15
name: page-upload
title: page_upload — đưa file trên máy vào một input[type=file]
depends_on: [14]
files_owned:
  - shared/mcp-tools.mjs
  - extension/src/sw.js
  - extension/src/bridge-client.mjs
  - README.md
  - tests/unit/tools-schema.test.mjs
  - tests/e2e/upload.spec.mjs
gate: G-Upload
---

# Phase 15 — `page_upload`

## Vấn đề (đo được)

Không có tool nào đưa được file trên máy vào trang. `page_click` vào nút "Choose file"
mở hộp chọn file của hệ điều hành — một cửa sổ native, `chrome.debugger` không điều khiển
được, và nếu nó mở ra thì nó chiếm màn hình cho tới khi người dùng bấm. `page_type` chỉ gõ
được vào phần tử nhận text. Nghĩa là mọi việc cần upload — avatar, tài liệu, ảnh — agent
không làm được, phải dừng lại nhờ người.

Đo tại chỗ:

```sh
grep -rn "setFileInputFiles" extension/src/ daemon/ shared/    # không có gì
```

## Task

### T15.1 — Tool `page_upload`

- Schema: `group: 'act'`, `annotations: ACT`, `paths` (1..10, bắt buộc) và `selector`
  tuỳ chọn, mặc định `input[type="file"]`.
- `extension/src/sw.js` → `pageUpload()`: `DOM.getDocument` → `DOM.querySelector` →
  kiểm `type="file"` qua `DOM.getAttributes` → `DOM.setFileInputFiles`.
- Đọc lại bằng `Runtime.evaluate`: `el.files` sau khi gắn. Chrome báo thành công mà input
  rỗng là đúng loại lỗi im lặng mà tool này phải không bao giờ trả về. Kết quả trả về là
  cái trang đang giữ, không phải cái tool định gửi.
- `multiple`: nếu input không có thuộc tính `multiple` mà `paths` có hơn 1 file thì từ chối
  trước khi gắn, thay vì để Chrome lặng lẽ bỏ bớt.

### T15.2 — Vì sao chọn bằng selector, không bằng ref

Đo trên trang test: một `input[type=file]` đang `display:none` **vẫn có** trong outline,
nhưng với `ref: null` và `hidden: true`. Nên nó hiện diện cho agent biết là có tồn tại, mà
không tool nào nhận `ref` chạm được vào nó. Đó chính là lý do tham số là CSS selector.

### T15.3 — Cái sàn: không upload bí mật

Upload là hành động duy nhất mà **trang đọc được đĩa của người dùng**, và agent là bên chọn
đường dẫn. Secret của cầu nối nằm ở `~/.chrome-agent-shell/secret`; một tool nhận path mà
không có sàn thì một trang độc, hoặc một prompt injection nhắm vào agent, đọc được đúng cái
khoá ký mọi lệnh gọi bridge.

Từ chối trước khi gắn, kèm lý do trong message:

- thư mục: `~/.chrome-agent-shell/`, `~/.ssh/`, `~/.aws/`, `~/.gnupg/`, `~/.kube/`,
  `~/.config/gcloud/`, `~/Library/Keychains/`
- file: `~/.netrc`, `~/.git-credentials`, `~/.docker/config.json`, `id_rsa`, `id_ed25519`,
  `id_ecdsa`, `id_dsa`, `.env*`
- đường dẫn tương đối bị từ chối, không tự đoán thư mục làm việc

Đây là danh sách chặn, không phải danh sách cho phép: nó không hứa mọi thứ ngoài danh sách
là an toàn, chỉ hứa những chỗ này không bao giờ đi qua. Người dùng vẫn là người quyết định
việc grant origin, và upload đi qua `action()` nên Pause chặn nó như mọi action khác.

### T15.4 — Gate

`tests/e2e/upload.spec.mjs` (G-Upload) kiểm, trên một trang thật:

1. file tới được trang: `el.files[0].name` và `.size` đúng, và `change` handler của trang
   đã chạy;
2. `~/.chrome-agent-shell/secret` và `~/.ssh/id_ed25519` bị từ chối trước khi gắn;
3. đường dẫn tương đối bị từ chối;
4. selector trỏ vào phần tử không phải file input bị từ chối, message nêu đúng tag;
5. input ẩn có trong outline với `ref: null` (đo, không suy đoán).

## Ghi chú thiết kế

Không thêm quyền Chrome nào: `debugger` đã có, và `DOM.setFileInputFiles` đi qua nó. Không
đụng tới `file://` — tool này gắn file vào một trang http(s) đang được grant, không mở file
như một trang.
