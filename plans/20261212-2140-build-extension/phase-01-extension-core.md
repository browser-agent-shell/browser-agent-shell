---
phase: 01
name: extension-core
title: Extension core — attach, input, screenshot, tab group
depends_on: [00]
blocks: [03, 04, 05]
parallel_with: [02]
files_owned:
  - extension/src/sw.js
  - extension/src/debugger.js
  - extension/src/input.js
  - extension/src/capture.js
  - extension/src/groups.js
  - tests/e2e/trusted.spec.mjs
gate: G-Trusted
---

# Phase 01 — Extension core

## Mục tiêu

Một service worker giữ được kết nối `chrome.debugger` ổn định, phát input ở tầng browser, chụp
screenshot có `clip`, và quản lý tab group. Không có overlay, không có DOM walker, không có panel.

Đây là phase **khó nhất về độ bền** — không phải về viết code, mà về sinh mệnh của service worker MV3.

## Phạm vi

Có:
- Vòng đời attach/detach, kể cả khi SW bị suspend.
- `Input.dispatchMouseEvent` / `dispatchKeyEvent` / `insertText`.
- `Page.captureScreenshot` với `clip`.
- `tabs.group` + `tabGroups.update`, gom theo domain.
- Tab ownership: chỉ đóng tab do task tạo.

Không có:
- Đọc DOM (phase 02).
- Overlay (phase 03).
- Lease (phase 04).

## Task

### T01.1 — Vòng đời debugger

`extension/src/debugger.js`:

```js
const attached = new Map();   // tabId -> { at, version }

export async function attach(tabId) { … }
export async function ensureAttached(tabId) { … }   // re-attach có backoff
export async function detach(tabId) { … }
export function isAttached(tabId) { … }
```

Yêu cầu:

1. `attach` bắt **ba** lỗi riêng biệt và trả mã khác nhau:
   - `Another debugger is already attached` → `DEVTOOLS_CONFLICT`, không retry, báo user đóng DevTools
   - `No tab with given id` → `TAB_GONE`, dọn state
   - còn lại → `ATTACH_FAILED`, retry tối đa 3 lần, backoff 250/500/1000 ms
2. Trạng thái ghi vào `chrome.storage.session` ngay sau khi attach thành công.
3. `chrome.runtime.onStartup` và `onInstalled` gọi `ensureAttached` cho tab đang là target.
4. `chrome.alarms` mỗi 30 s kiểm tra `chrome.debugger.getTargets()` — nếu target không còn
   `attached: true` thì re-attach.

**Đây là phần phải test kỹ nhất.** MV3 suspend SW sau ~30 s idle; attach **không** sống qua suspend.

### T01.2 — Input dispatch

`extension/src/input.js`:

```js
export async function click(tabId, { x, y, button = 'left', clickCount = 1 })
export async function drag(tabId, points, { stepDelayMs = 9 })
export async function type(tabId, text)
export async function key(tabId, { key, code, modifiers = [] })
export async function scroll(tabId, { x, y, deltaY })
```

Quy tắc bắt buộc:

- `mouseMoved` dùng `button: 'none'`, `buttons: 1` khi đang kéo.
- `mouseReleased` dùng `button: 'left'`, `buttons: 0`.
- Mỗi dispatch bọc trong `leaseGuard.around(() => …)` (hook rỗng ở phase này, phase 04 nối vào).
- `type` dùng `Input.insertText` cho chuỗi dài, `dispatchKeyEvent` cho từng phím khi cần `keydown` thật.
- Không bao giờ dùng `element.click()`.

### T01.3 — Screenshot

`extension/src/capture.js`: `Page.captureScreenshot` với `clip` lấy từ `getBoundingClientRect()`
của vùng cần chụp, `captureBeyondViewport: true`.

Trả `{ dataBase64, width, height, scale }`. Ghi rõ trong docstring: **không** dùng
`chrome.tabs.captureVisibleTab` (cần `activeTab`, cần user click toolbar).

### T01.4 — Tab group

`extension/src/groups.js`:

```js
export async function groupForDomain(tabId, { title, color = 'blue' })
export async function ensureAgentGroup(domain)
export async function sweepIdle({ maxIdleMinutes = 30 })
```

Học từ Claude in Chrome: gom **theo domain**, lưu `{ mainTabId, domain, chromeGroupId, createdAt,
memberStates: Map }`, dọn khi idle 30 phút.

### T01.5 — Tab ownership

Đánh dấu tab do agent tạo bằng `sessionStorage`-key trong `chrome.storage.session`, mapping
`tabId → { owned: true, createdAt }`. `tabs.close` chỉ chấp nhận tab có `owned: true`.

## Verification

```sh
npm run test:trusted
npm run test:e2e -- core-lifecycle
```

`trusted.spec.mjs` assert:
- 100 input dispatch → `isTrusted === true` cho tất cả
- 0 `pointermove` với `buttons: 0` do extension phát ra
- `Page.captureScreenshot` trả ảnh có `width × height` khớp `clip`

`core-lifecycle.spec.mjs` assert:
- Attach → kill SW (`chrome.runtime.reload()` từ CDP) → gọi lại → attach lại được
- DevTools mở trùng → trả `DEVTOOLS_CONFLICT`, không throw
- Tab group tạo, đổi màu, đổi tên, `collapsed === false`
- Đóng tab không owned → bị từ chối

## Done criteria

- [ ] `G-Trusted` xanh
- [ ] Attach sống lại sau khi SW bị kill, ≤ 2 s
- [ ] `DEVTOOLS_CONFLICT` phân biệt được với `ATTACH_FAILED`
- [ ] Screenshot có đúng kích thước vùng clip
- [ ] Tab group gom theo domain, idle sweep chạy
- [ ] Không có chỗ nào gọi `element.click()`

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| SW suspend làm rơi attach | `chrome.alarms` + `ensureAttached` + test kill-SW |
| `chrome.debugger` không cho attach 2 tab cùng lúc? | Thực tế cho phép nhiều tab, nhưng test 2 tab để chắc |
| `insertText` không kích hoạt `keydown` | Dùng `dispatchKeyEvent` cho field cần validate từng phím; ghi rõ trong docstring |
| Group theo domain tạo quá nhiều group | Idle sweep 30 phút + tối đa 8 group agent cùng lúc |

## Bàn giao

Phase 03 (overlay) và 05 (daemon) bắt đầu được. Phase 04 chờ 03.
