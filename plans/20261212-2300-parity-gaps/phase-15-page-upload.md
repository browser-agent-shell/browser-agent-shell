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

### T15.5 — Đo trên site thật: trang tự xoá input sau khi đọc

Lần chạy đầu trên `github.com/organizations/chrome-agent-shell/settings/profile` báo:

```
Chrome accepted the files but the input holds 0 of 1
```

Nhưng ảnh chụp màn hình cho thấy GitHub **đã** mở "Crop your new profile picture" với
đúng ảnh. Nguyên nhân: uploader đọc `File` rồi tự đặt `input.value = ''`, nên `input.files`
rỗng ngay sau khi gắn. Một phép kiểm "files phải còn đó" biến một lần upload thành công
thành lỗi.

Cách sửa, và đây là hợp đồng của tool từ giờ:

1. Trước khi gắn, cài listener `change` ở **capture phase** trên chính input, để nó chạy
   trước handler của trang và ghi lại `files.length` tại thời điểm sự kiện.
2. Gắn file. Sau đó chờ tối đa ~500 ms cho listener lên tiếng, đọc song song `files` hiện tại.
3. Thành công khi `change` đã bắn với đủ số file, **hoặc** `files` vẫn còn đủ. Bằng chứng là
   "trang đã nhận", không phải "input còn giữ".
4. Kết quả nói rõ `consumedByPage: true` khi trang lấy file rồi xoá input.

Cũng từ lần chạy này: `nodeId` không đủ. Lần đầu tool dùng `DOM.querySelector` rồi
`DOM.setFileInputFiles({nodeId})`; Chrome nhận lệnh, node bị thay, input rỗng. Chuyển sang
`objectId` từ `Runtime.evaluate` thì gắn và đọc lại trên đúng một handle.

Ba chi tiết nữa đo được, đều đã thành assertion trong G-Upload:

- input file **ẩn** nằm trong outline với `ref: null`; input file **hiện** thì có ref (bấm vào
  sẽ mở hộp chọn file của OS — đúng thứ tool này để tránh);
- trang có thể có nhiều `input[type=file]` (GitHub: một cái cho avatar), nên có tham số `index`;
- khi thất bại, message liệt kê các input khớp kèm `id`, `accept`, `disabled`, `rendered`,
  `files` — để lần sau không phải đoán.

Đo trên trang settings của GitHub:

```js
[{ index: 0, id: "avatar-upload-input", accept: null, disabled: false, rendered: false, files: 0 }]
```
