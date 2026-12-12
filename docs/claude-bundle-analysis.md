# Phân tích bundle Claude in Chrome

Ngày: 2026-12-12. Mục đích: xác định cơ chế thật của Claude for Chrome để kiểm tra xem kiến trúc
trong spec này có đúng hướng, thay vì suy đoán.

**Nguồn:** Chrome Web Store update service (public), extension ID `fcoeoabgfenejglbffodgkkbkcdhcgfn`,
phiên bản **1.0.112**, CRX3, 8.1 MB, 526 entry sau khi giải nén.

```sh
curl -sSL -o ext.crx "https://clients2.google.com/service/update2/crx?response=redirect\
&os=mac&arch=arm64&os_arch=arm64&nacl_arch=arm64&prod=chromiumcrx&prodchannel=unknown\
&prodversion=159.0.8154.58&acceptformat=crx2,crx3&x=id%3Dfcoeoabgfenejglbffodgkkbkcdhcgfn%26uc"
# CRX3: bỏ 12 byte header + header_len, phần còn lại là zip
```

> Đây là đọc bundle công khai để hiểu kiến trúc. **Không có dòng code nào được copy** vào spec này.

---

## 1. Manifest — quyền thật

```json
{
  "manifest_version": 3,
  "name": "Claude",
  "version": "1.0.112",
  "minimum_chrome_version": "116",
  "permissions": [
    "sidePanel", "storage", "activeTab", "scripting",
    "debugger", "tabGroups", "tabs", "alarms",
    "contextMenus", "notifications", "webNavigation",
    "declarativeNetRequestWithHostAccess", "offscreen",
    "nativeMessaging", "unlimitedStorage", "downloads",
    "identity", "idle", "favicon"
  ],
  "host_permissions": ["<all_urls>"]
}
```

Xác nhận: **`debugger` + `tabGroups` + `sidePanel` + `nativeMessaging`** — đúng bốn quyền mà spec
này dựa vào.

`commands`: `toggle-side-panel` (Cmd+E), `focus-side-panel`, `stop-claude`.

`externally_connectable`: chỉ `claude.ai` / `*.claude.ai`.

## 2. Content scripts (5)

| File | Chạy trên | Khi nào |
| --- | --- | --- |
| `content-script.ts-loader` | `claude.ai/*` | document_end |
| `panel-zoom-keys.ts-loader` | `claude.ai/*` (all_frames) | document_start |
| **`accessibility-tree.js`** | **`<all_urls>` (all_frames)** | **document_start** |
| `cursor-motion.iife.js` + **`agent-visual-indicator.js`** | `<all_urls>` | — |
| `index.tsx` | `meet.google.com/*` | — |

`accessibility-tree.js` được khai báo trong `web_accessible_resources` cho `<all_urls>` cùng
`agent-visual-indicator.js` — tức agent có thể yêu cầu inject lại.

## 3. Tầng đọc trang: DOM walker tự viết

File tên `accessibility-tree.js` (16 KB) nhưng **không** gọi CDP `Accessibility.getFullAXTree`.

```js
window.__claudeElementMap = {};                 // ref → element
window.__claudeElementReverseMap = new WeakMap(); // element → ref
window.__claudeRefCounter = 0;
window.__generateAccessibilityTree = function(depth, ...) { ... }
```

Tham số và hằng số đọc được:

| Tham số | Giá trị |
| --- | --- |
| depth mặc định | 15 |
| budget thời gian | 1500 ms (một nhánh) / 3000 ms (tổng) |
| max elements | 10000 (`truncated at 10000 elements`) |
| max chars | 50000 mặc định |
| cờ | `redactMaskedFields`, `readShadowRoots`, `findData`, `fileInputRefs` |

Trả về `{ pageContent, viewport: {width, height} }` (+ `fileInputRefs`, `findNodes`).

Ref được giữ qua `WeakRef` và dọn bằng `.deref()` — ref chết thì xoá khỏi map. Đây là cách xử lý
"stale ref" gọn hơn so với đếm snapshotId.

### 3.1 Lọc hiển thị — giống hệt chromewhale

```js
e.checkVisibility({
  checkOpacity: true,
  checkVisibilityCSS: true,
  opacityProperty: true,
  visibilityProperty: true
})
```

Fallback khi không có `checkVisibility`:

```js
display && visibility !== "hidden" && opacity !== "0"
  && e.offsetWidth > 0 && e.offsetHeight > 0
```

**Hệ quả:** lỗi "snapshot trả rỗng" mà chromewhale gặp (Canva, DeepSeek) **cũng là rủi ro với
Claude in Chrome** ở tầng này. Khác biệt duy nhất: họ có `debugger` nên vẫn còn đường khác.

### 3.2 Phát hiện field nhạy cảm (rất kỹ)

```js
// 1. type
"password" === type || "hidden" === type

// 2. marker do extension gắn
element[Symbol.for("claude.sensitiveField")]

// 3. nội dung bị che bằng CSS
getComputedStyle(el).webkitTextSecurity !== "none"
  || /text-security/i.test(getComputedStyle(el).fontFamily)

// 4. autocomplete
["current-password", "new-password", "one-time-code",
 "cc-number", "cc-csc", "cc-exp", "cc-exp-month", "cc-exp-year"]
```

Điểm 3 là thứ spec này nên copy về *ý tưởng*: nhiều site ẩn chữ bằng `-webkit-text-security` thay vì
`type="password"`, nên chỉ kiểm `type` là hụt.

### 3.3 Shadow DOM

`readShadowRoots` bật thì họ xử lý `HTMLSlotElement.assignedNodes({flatten:true})`, cache theo
`WeakMap`, và lấy `host` để lần ngược ra document gốc. Có giới hạn riêng cho web component quá lớn.

## 4. Tầng điều khiển: CDP qua `chrome.debugger`

Các CDP method tìm thấy trong bundle:

| Method | Số lần | Dùng cho |
| --- | --- | --- |
| `Page.captureScreenshot` | 7 | chụp tab |
| `Page.enable` / `Page.getFrameTree` | 6 / 4 | theo dõi navigation |
| `Page.startScreencast` / `stopScreencast` | 1 / 4 | stream màn hình liên tục |
| `Page.handleJavaScriptDialog` | 3 | tự xử lý alert/confirm |
| `Page.bringToFront` | 2 | đưa tab lên trước |
| **`Input.dispatchMouseEvent`** | **2** | **click / drag / move** |
| **`Input.dispatchKeyEvent`** | **2** | **gõ phím** |
| **`Input.insertText`** | **1** | **chèn text** |
| `Input.cancelDragging` | 1 | huỷ drag |
| `Emulation.setFocusEmulationEnabled` | 2 | giữ focus khi tab nền |
| `Network.setBypassServiceWorker` | 3 | tránh cache SW |
| `Runtime.evaluate` | 1 | đọc state trong page |

**Đây là xác nhận cuối cùng**: input đi qua CDP, không phải `element.click()`. Khớp với phép thử ở
`verification.md`.

### 4.1 Cursor motion

Trong `dispatchMouseEvent` của họ có:

```js
presenceAsked      // đã hỏi user về "presence" chưa
skipCursorWait     // bỏ qua chờ animate
jumpAfterIdleS     // sau N giây idle thì nhảy thẳng, không glide
glideMaxMs         // thời gian tối đa để trượt con trỏ tới đích
```

Cộng với `cursor-motion.iife.js` và `agent-visual-indicator.js` trong content script — họ **animate
con trỏ chuột** khi agent thao tác. Mục đích thực tế: user nhìn thấy agent đang làm gì thay vì
element đột ngột đổi trạng thái. Spec này nên thêm như tuỳ chọn **vì lý do UX**, không phải để né
phát hiện bot.

## 5. Tab group

```js
chrome.tabGroups.update(groupId, {
  title: "<domain hoặc tên task>",
  color: chrome.tabGroups.Color.ORANGE,
  collapsed: false
});
```

Cấu trúc state đọc được:

```js
{
  mainTabId,
  createdAt: Date.now(),
  domain,              // group gắn theo DOMAIN, không phải một group khổng lồ
  chromeGroupId,
  origin,
  memberStates: new Map()
}
```

Idle: `18e5` = **1 800 000 ms = 30 phút**, key `shared-tabs-idle`. Có `tabGroups.get` (17 lần) để
kiểm tra group còn tồn tại trước khi dùng, và `tabGroups.query` (1 lần).

Bài học: gom theo domain + idle cleanup, không phải một group vô hạn.

## 6. Tool surface (tên thật)

```
computer:
  click, double_click, right_click, middle_click, mouse_move,
  left_click_drag, left_mouse_down, left_mouse_up, type, key,
  hold_key, scroll, screenshot, zoom, drag, batch, cursor_position

read_page, find, form_input, get_page_text, navigate
tabs_context_mcp, tabs_create_mcp, tabs_close_mcp
update_plan, read_console_messages
resize_window, zoom, upload_image, gif_creator, shortcut, browser_batch
```

Ngoài extension còn `computer_app_*` (điều khiển app native: `list_apps`, `screenshot`, `menu`,
`bring_to_current_space`, `request_full_control`, `release_lock`...) — đó là app desktop, không
phải phần extension.

Mã lỗi: `computer_element_not_found`, `computer_permission_denied`, `computer_action_failed`,
`computer_exception`.

## 7. Transport

**Không có loopback.** Không tìm thấy `http://127.0.0.1:*` hay `http://localhost:*` trong assets.
Endpoint là `claude.ai` (`externally_connectable` chỉ cho domain đó).

Native messaging host: `com.anthropic.claude_browser_extension` (label "Desktop"), wrapper gọi
`claude --chrome-native-host`. Trên máy này nó nối tới Suijin claude-profiles.

Nghĩa là: panel chat với cloud, không với daemon local. Spec này chọn ngược lại vì agent chạy local.

## 8. Không đọc được gì

- **Prompt hệ thống** của agent.
- **State machine** đầy đủ của session/plan.
- Logic chọn element khi `read_page` thiếu — chỉ thấy nó tồn tại qua `find` và toạ độ click.
- Không có source map; tên biến đã bị rút gọn (`e`, `t`, `n`, `r`).

## 9. Kết luận cho spec

| Câu hỏi | Trả lời từ bundle |
| --- | --- |
| Có dùng `chrome.debugger`? | **Có** — `debugger` permission + `Input.*` |
| Có gom tab vào group? | **Có** — `tabGroups`, `Color.ORANGE`, theo domain, idle 30 phút |
| Có view riêng? | **Có** — `sidePanel` + `Cmd+E` |
| Đọc trang bằng CDP AX tree? | **Không** — DOM walker tự viết |
| Có local daemon? | **Không** — cloud |
| Có animate con trỏ? | **Có** |

Kiến trúc trong `README.md` §4 khớp với họ ở mọi tầng trừ transport, và transport khác là do
hoàn cảnh (agent local vs cloud) chứ không phải do sai kỹ thuật.
