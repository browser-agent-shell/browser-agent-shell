# First run on your real Chrome

What the automated gates do **not** cover, stated up front:

| Đã test | Chưa test |
| --- | --- |
| Chrome 159 stable, qua CDP `Extensions.loadUnpacked` | **Profile cá nhân của bạn** — mọi gate dùng profile tạm |
| Trang test dựng tại chỗ, có chủ đích | **Site thật** với session đăng nhập, CSP, SPA nặng |
| Một process, một tab, vài phút | **Chạy hàng giờ** — MV3 có suspend worker sau ~30 s idle |
| Bridge secret đi qua native messaging host (đã test 9 unit test) | **Chrome thật khởi động host** — chỉ kiểm được trên máy bạn |

Nghĩa là: code đúng theo những gì đã đo, nhưng "đã đo" chưa bao gồm Chrome của bạn
với 40 tab đang mở.

## 1. Load extension (một lần)

```sh
cd ~/Self-Works/browser-agent-shell
node scripts/build.mjs      # kiểm manifest + đóng gói; in sha256
```

1. `chrome://extensions` → bật **Developer mode**
2. **Load unpacked** → chọn thư mục `extension/` (không phải `dist/`)
3. Extension ID phải là `pjmldnpglfpgifakoopolakbefmpaehp`. Nếu khác, `key` trong
   manifest đã bị đổi — đừng tiếp tục, báo lại.
4. Panel phải tự chọn tab đang xem làm Target. Nếu ghi *no tab selected*, bấm
   **Use current tab**.
5. Bật **Service worker** → **Errors** một lần, xem có dòng đỏ nào không.

## 2. Kiểm tra không cần daemon (2 phút)

Mở một tab bất kỳ (ví dụ `https://example.com`), mở side panel bằng **⌘E** hoặc icon.

| Kiểm | Kỳ vọng | Nếu sai |
| --- | --- | --- |
| Panel mở | thấy `Agent is connected, idle` + Target = tab bạn đang xem | gửi ảnh panel |
| Bấm `Pause` | nhãn đổi `Paused (agent still connected)` ≤ 100 ms | đo bằng mắt, báo |
| Overlay | khung xanh whale quanh viewport + badge | chụp màn hình |
| `⌘⇧E` (stop) | panel `Paused`, debugger nhả | xem log |
| Overlay trong iframe | **không** có khung riêng trong iframe, chỉ ở top | — |

Console của service worker (`chrome://extensions` → *Service worker*):

```js
await globalThis.__agentShell.status()          // target phải có tabId, không null
await globalThis.__agentShell.pageSnapshot({ budgetMs: 1500 })
```

Lần đầu trên một origin sẽ **bị từ chối** với `ORIGIN_NOT_GRANTED` — đúng như thiết
kế. Nhìn sang panel: mục **Sites** hiện origin đó với hai nút. Bấm
*Allow for this session*, rồi gọi lại `pageSnapshot`.

Kết quả phải có `outline` thật, `diagnostics.ms < 1500`. Trang nặng thì
`diagnostics.truncated: true` — **hành vi đúng**, không phải lỗi: nó nói rõ đã thấy
bao nhiêu trên tổng bao nhiêu.

## 3. Thử trên một site thật bạn hay dùng

Chọn một trang **không** phải ngân hàng, không phải form thanh toán. Làm theo thứ tự:

1. `pageSnapshot` → phải thấy nút/link thật của trang
2. `pageFind({ query: 'một chữ trên nút bạn thấy' })` → trả về đúng ref, `matchedBy`
   nói là `exact` / `prefix` / `contains`
3. `pageClick` theo ref → nút phải phản ứng, con trỏ overlay nằm đúng chỗ
4. `pageGetText` → đọc được nội dung, **không** có giá trị field nào
5. `pageConsole` → nếu trang có lỗi JS, thấy được
6. **Di chuột khi agent đang kéo** → overlay đổi `Paused — you took control`,
   agent dừng, không tự chạy tiếp

Thứ tự đó có chủ đích: mỗi bước chỉ dùng thứ bước trước đã chứng minh.

## 4. Đường MCP (cần daemon) — cài một lần, không paste gì

Native messaging host đã có. Cài một lần:

```sh
sh scripts/install-native-host.sh --dry-run   # xem trước, không ghi gì
sh scripts/install-native-host.sh             # ghi manifest cho 4 browser
```

Script này làm đúng hai việc: `chmod +x` cho `daemon/native-host.mjs`, và ghi
`com.browser_agent_shell.json` vào `NativeMessagingHosts/` của Chrome / Chromium /
Edge / Brave (mỗi manifest chỉ cho đúng một extension ID).

Sau đó, mỗi lần dùng:

```sh
npm run daemon
```

Daemon ghi `~/.browser-agent-shell/session.json` (quyền `0600`) chứa port và secret.
Extension tự hỏi host khi khởi động và tự nối — **không ai gõ secret**.

Kiểm nhanh xem host trả đúng không (thay đường dẫn repo của bạn):

```sh
node -e '
const {spawn}=require("node:child_process");
const c=spawn(process.argv[1]);
const b=Buffer.from(JSON.stringify({type:"config"}));const h=Buffer.alloc(4);h.writeUInt32LE(b.length,0);
c.stdin.end(Buffer.concat([h,b]));let o=Buffer.alloc(0);c.stdout.on("data",d=>o=Buffer.concat([o,d]));
c.on("exit",()=>{const n=o.readUInt32LE(0);const m=JSON.parse(o.subarray(4,4+n));
console.log(m.ok?`port ${m.port}, daemon ${m.daemonPid}`:`refused: ${m.code}`)});' \
  "$PWD/daemon/native-host.mjs"
```

### Gỡ host

```sh
sh scripts/install-native-host.sh --uninstall --dry-run   # liệt kê
sh scripts/install-native-host.sh --uninstall             # xoá manifest
```

## 5. Những gì sẽ hỏng theo cách tôi *dự đoán* — hãy xác nhận hoặc bác bỏ

Đây là phần đáng giá nhất khi test thật, vì tôi không đo được:

| Dự đoán | Dấu hiệu nếu đúng |
| --- | --- |
| Site có CSP chặt vẫn nhận overlay (stylesheet inject bằng text, không phải `<link>`) | khung vẫn hiện |
| Site dùng shadow DOM đóng: content script thấy qua `chrome.dom.openOrClosedShadowRoot` | `diagnostics.shadowRoots.closed > 0`, có element bên trong |
| Trang SPA render muộn: snapshot đầu có thể thiếu | `pageSnapshot` lần 2 đầy hơn — retry, không phải lỗi |
| Iframe **khác origin**: không click được, `pageFrames` trả `granted` theo origin của frame | cần grant riêng |
| MV3 suspend sau ~30 s: debugger rơi, alarm re-attach | lần action đầu sau khi rảnh lâu chậm hơn ~1 s, không lỗi |
| Trang có `confirm()`: dialog tự dismiss, trang nhận `false` | `pageDialog status` báo `recentAutoDismissals > 0` |

## 6. Nếu có gì sai

Gửi kèm ba thứ này, đủ để tôi lần ra:

1. `chrome://extensions` → Service worker → **Errors** (toàn bộ)
2. Kết quả `globalThis.__agentShell.log()` (mảng log, copy hết)
3. Ảnh chụp tab lúc lỗi — overlay có đang ở đúng chỗ không

Log có `step`, `tabId`, `code` cho mọi action, nên một lần copy thường đủ để biết
nó dừng ở đâu.

## 7. Gỡ

```sh
sh scripts/uninstall.sh --dry-run    # liệt kê, không xoá
```

Extension: bấm **Remove** trong `chrome://extensions` (xoá luôn `chrome.storage` của
nó). Không đụng tab hay profile của bạn.
