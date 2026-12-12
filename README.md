# chrome-agent-shell

> Bộ extension cho phép AI agent điều khiển **trình duyệt cá nhân của user** (đã đăng nhập sẵn),
> có **view riêng** để xem agent đang làm gì, và **gom các tab agent điều khiển vào một tab group riêng**
> — cùng mô hình UX với Claude for Chrome.

**Trạng thái:** spec / tiền triển khai. Kiến trúc cốt lõi **đã được kiểm chứng chạy thật** trên
Chrome for Testing 151 (xem [§8](#8-bằng-chứng-kiểm-chứng)).

---

## 1. TL;DR

Làm được. Bốn câu chốt:

1. **Không thể** attach CDP từ bên ngoài vào Chrome cá nhân: từ Chrome 136, `--remote-debugging-port`
   bị **bỏ qua** với profile mặc định. Đây là ràng buộc quyết định toàn bộ kiến trúc.
2. **Phải** dùng `chrome.debugger` **bên trong extension** — nó cấp CDP mà không cần port, không cần
   relaunch Chrome, và chạy đúng trên profile đang đăng nhập của user.
3. `chrome.debugger` + `Input.dispatchMouseEvent` tạo ra **trusted events thật** (`isTrusted: true`),
   nên vẽ được lên `<canvas>`, điều khiển được SPA — chính xác thứ mà các extension kiểu DOM-click
   không làm được.
4. **Overlay whale blue + con trỏ riêng của agent là bắt buộc**, không phải tuỳ chọn (§7.3). Đã kiểm chứng:
   overlay vẽ đúng toạ độ click thật, không chặn input của user, và page không chạm được vào nó.
5. **Phải có input arbitration** (§5.4). Chuột thật của user và chuột của agent là hai nguồn độc lập
   và giẫm lên nhau — đo được: 90 move CDP → `buttons: 1` cả 90; 10 move chuột OS → `buttons: 0` cả 10.
   Không xử lý thì thao tác của agent bị bẻ sang toạ độ người dùng.

---

## 2. Vì sao một extension "kiểu chromewhale" thất bại

Phần này ghi lại chẩn đoán từ một lần chạy thật, để không lặp lại sai lầm.

| Triệu chứng quan sát được | Nguyên nhân thật |
| --- | --- |
| `page_snapshot` trên canva.com chỉ trả 12 link sidebar, dù trang render đầy đủ | `walk()` gọi `visible()` rồi `return` → **bỏ cả subtree** khi `checkVisibility({checkOpacity,checkVisibilityCSS})` fail |
| Trang DeepSeek hiển thị trước mắt nhưng snapshot trả **0 element, 0 text** | không có grant cho origin đó, và tool im lặng trả rỗng thay vì báo "chưa cấp quyền" |
| `page_click` không tạo được nét vẽ trên canvas | `element.click()` phát **untrusted event**; site/canvas bỏ qua |
| ChatGPT trả về 0 text | cùng cơ chế trên |

**Bài học thiết kế:** điều khiển trình duyệt bằng DOM thao tác (`querySelector` + `.click()` + `.value=`)
là ngõ cụt với app hiện đại. Phải đi qua **input ở tầng browser** (CDP).

Còn việc **đọc** trang thì DOM walk vẫn dùng được — Claude in Chrome cũng làm vậy (§12.2). Điều
kiện là **luôn có đường quan sát thứ hai** (screenshot + click theo toạ độ) cho khi walk trả rỗng.

---

## 3. Ràng buộc quyết định kiến trúc

### 3.1 Chrome 136+ chặn remote debugging trên profile mặc định

Từ Chrome 136, `--remote-debugging-port` / `--remote-debugging-pipe` bị **ignore** khi dùng
`--user-data-dir` mặc định (hardening chống đánh cắp cookie/session).
→ Không thể "bật một cổng rồi nói chuyện CDP với Chrome của user".

Hệ quả: **toàn bộ quyền điều khiển phải nằm trong extension**, qua `chrome.debugger`.
(Cùng lý do khiến Playwright/Puppeteer không thể bám vào Chrome cá nhân — chúng buộc phải mở
profile riêng, tức mất session của user.)

### 3.2 `chrome.debugger` là đường duy nhất còn lại

```js
await chrome.debugger.attach({ tabId }, "1.3");
await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
```

Đánh đổi đã biết:

- **Độc quyền:** một tab chỉ có một debugger. Nếu user mở DevTools trên tab đó, attach sẽ fail
  (`Another debugger is already attached`). Phải bắt lỗi này và báo rõ, không retry mù.
- **Không chạm được** `chrome://`, Chrome Web Store, trang extension, `file://` (trừ khi user bật).
- **Infobar:** tài liệu Chrome nói attach sẽ hiện thanh thông báo và không tắt được. *Quan sát thực tế*
  trên Chrome for Testing 151: **không thấy thanh này** (chỉ có notice của bản for-testing).
  → Cần verify lại trên Chrome stable 159 trước khi hứa hẹn UX.

### 3.3 Vì sao cần tab group

`chrome.tabGroups` cho phép gom tab agent mở vào một group có **màu + tên** — đây là cách Claude for Chrome
làm để user phân biệt "tab của tôi" và "tab của agent". Không cần quyền đặc biệt ngoài `"tabGroups"`.

Đã verify: `chrome.tabs.group({tabIds})` → `chrome.tabGroups.update(gid, {color:"purple", title:"Agent"})`
→ group hiện đúng trên tab strip.

---

## 4. Kiến trúc

```
┌──────────────────────────────────────────────────────────────────────┐
│  Chrome của user (profile cá nhân, đã đăng nhập)                     │
│                                                                      │
│  ┌────────────────────────┐        ┌──────────────────────────────┐  │
│  │  Side Panel (view riêng)│        │  Service Worker (MV3)        │  │
│  │  • trạng thái agent     │◄──────►│  • chrome.debugger attach    │  │
│  │  • log hành động        │  port  │  • Input.* (trusted events)  │  │
│  │  • nút Pause / Stop     │        │  • Accessibility.getFullAXTree│ │
│  │  • grant theo origin    │        │  • Tab.* / Page.* / DOM.*    │  │
│  └────────────────────────┘        │  • tabGroups gom tab agent   │  │
│                                    └──────────────┬───────────────┘  │
│                                                   │ native messaging  │
└───────────────────────────────────────────────────┼──────────────────┘
                                                    │ stdio (framed JSON)
                                    ┌───────────────▼────────────────┐
                                    │  Local daemon (Node)           │
                                    │  • MCP server (stdio cho agent)│
                                    │  • HTTP bridge (long-poll)     │
                                    │  • pairing HMAC, origin gate   │
                                    │  • audit log                   │
                                    └───────────────┬────────────────┘
                                                    │ MCP
                                    ┌───────────────▼────────────────┐
                                    │  AI Agent (Codewhale, ...)     │
                                    └────────────────────────────────┘
```

### 4.1 Ba thành phần

**A. Extension (MV3)** — nơi duy nhất giữ quyền điều khiển browser.
- `service_worker` giữ trạng thái attach/debugger.
- `side_panel` là "view riêng": hiển thị agent đang làm gì, log từng action, nút Pause toàn cục.
- `content script` chỉ dùng để **vẽ overlay** (highlight element agent sắp chạm), **không** để thao tác.

**B. Local daemon (Node ≥ 22)** — cầu nối.
- Nói MCP (stdio) với agent, nói HTTP loopback (long-poll) với extension.
  Không dùng SSE: `EventSource` không tồn tại trong MV3 service worker. Xem
  `daemon/README.md` §"Vì sao long-poll".
- Chịu trách nhiệm **pairing** và **gate theo origin**: mọi call phải được user đồng ý ở panel trước.
- Loopback-only. Từ chối request có `Origin` web hoặc `Host` lạ (chống DNS rebinding).

**C. Agent** — bất kỳ MCP client nào (Codewhale, Claude Code, ...).

### 4.2 Vì sao tách daemon thay vì để extension tự lo

Giống lập luận của chromewhale (đúng): tool đến qua MCP thì đi qua **permission profile + approval prompt**
của agent. Tool do extension đăng ký trực tiếp với runtime sẽ mang `ApprovalRequirement::Auto` → **bỏ qua
mọi bước duyệt**. Tách daemon giữ được cổng duyệt.

### 4.3 Pairing (không có token trong browser)

Mỗi request ký HMAC trên nonce một lần dùng:

```
extension → GET /challenge        → { nonce }
extension → POST /call  { nonce, hmac, payload }
daemon    → 200 { hmac_proof, result }
```

Panel **không chạy gì** cho tới khi nhận được `hmac_proof` hợp lệ. Nhờ vậy kẻ chiếm port lúc
không có session không học được gì tái sử dụng được.

---

## 5. Mô hình quyền & an toàn

Nguyên tắc: **user là người cấp quyền, theo từng origin, và luôn có nút dừng.**

| Lớp | Cơ chế |
| --- | --- |
| Origin | Lần đầu agent chạm một site, panel hỏi. Mặc định **"Allow for this session"** (Chrome quên khi thoát). **"Always allow"** là click riêng. |
| Chrome host permission | Grant trong panel ↔ `chrome.permissions.request({origins})`, thu hồi được. |
| Field nhạy cảm | Từ chối tuyệt đối `password`, OTP/one-time-code, thẻ thanh toán. Không có ngoại lệ. |
| Hành động không thể hoàn tác | Submit form / click kiểu pay-send-delete → luôn cần confirm riêng. |
| Kill switch | **Pause** dừng mọi tool cùng lúc, không ngắt chat. |
| Prompt injection | Mọi text đọc từ trang bọc trong envelope có marker ngẫu nhiên mỗi block. Page text là **dữ liệu**, không phải chỉ dẫn. |
| Audit | Mọi action ghi lại: thời điểm, origin, tool, kể cả `refused`. |
| **Input arbitration** | Agent và user **không bao giờ** cùng điều khiển tab một lúc. Xem §5.4. |

**Không bao giờ làm:**
- Gõ vào field mật khẩu/OTP/thẻ (kể cả khi user yêu cầu — chỉ user tự làm).
- Tự đóng tab của user (chỉ đóng tab do task tạo ra).
- Đổi foreground window của user khi không cần.
- Chạm `chrome://`, Web Store, `file://`.

### 5.4 Input arbitration — agent và user không cùng lái một tab

Phát hiện từ test con mèo (`docs/cursor-flex-test.md` §5.1): **chuột thật của user và chuột của
agent là hai nguồn input độc lập, và chúng giẫm lên nhau.**

Đo được: 90 move do CDP phát ra → `buttons: 1` cả 90. 10 move do chuột hệ điều hành thật → `buttons: 0`
cả 10. Khi harness ngây thơ vẽ cả hai, nét bị bẻ sang toạ độ của user thành một chùm đường toả
(`docs/proof-two-cursors.png`). Không frame nào của CDP sinh ra sự kiện `buttons: 0` — nguồn ngoại lai
là người.

Đây không phải lỗi test. Trong Chrome thật, user **luôn** có thể di chuột giữa lúc agent đang kéo,
đang hover menu, đang cuộn, đang gõ. Hệ quả nếu bỏ qua:

| User làm gì giữa thao tác agent | Hỏng cái gì |
| --- | --- |
| Di chuột khi agent đang kéo | nét/drag bị bẻ sang toạ độ user |
| Di chuột khi agent đang hover menu | menu đóng trước khi agent click |
| Cuộn khi agent đang đọc | snapshot cũ, `[eN]` trỏ sai chỗ |
| Gõ khi agent đang type | text trộn hai nguồn |
| Chuyển tab khi agent đang chạy | target cũ, thao tác rơi vào tab khác |

**Cơ chế: control lease.**

```
        ┌──────────── agent giữ lease ────────────┐
user ──►│ phát hiện input người → nhả lease ngay  │
        │ agent: pause, không dispatch             │
        └──────────────────────────────────────────┘
                          │ user idle ≥ 600 ms
                          ▼
                  agent xin lại lease
```

Phát hiện input người: listener `pointermove`/`pointerdown`/`keydown`/**`wheel`** ở content script,
nhưng **chỉ** đếm sự kiện có dấu hiệu của người:

| Sự kiện | Của agent (CDP) | Của người | Trạng thái |
| --- | --- | --- | --- |
| `pointermove` trong lúc kéo | `buttons: 1` | `buttons: 0` | **đã đo** — tín hiệu tin được |
| `pointerdown` / `pointerup` | `isTrusted: true` | `isTrusted: true` | **đã đo** — không phân biệt được |
| `keydown` | ? | ? | **chưa đo** — giả định là giống nhau, phải test |
| `wheel` | ? | ? | **chưa đo** — giả định là giống nhau, phải test |

Chỉ dòng đầu là tín hiệu đã kiểm chứng. Hai dòng cuối là giả định, và nếu sai thì cơ chế lease
phải dựa vào đối chiếu toạ độ/cờ nội bộ thay vì thuộc tính sự kiện.

**Cảnh báo quan trọng:** CDP tạo `isTrusted: true`, nên **không thể** phân biệt agent với người bằng
`isTrusted`. Phải dùng cách khác:

1. **Cờ nội bộ.** Background đặt `leaseHeld = true` quanh mỗi lần dispatch. Content script bỏ qua mọi
   sự kiện đến trong cửa sổ ±`50 ms` quanh một lần dispatch.
2. **Đối chiếu toạ độ.** Sự kiện có `(x,y)` không khớp bất kỳ điểm nào agent vừa phát → là của người.
3. **`buttons: 0` trong lúc agent đang giữ `buttons: 1`** → chắc chắn là của người (đây là tín hiệu
   đã chứng minh được ở trên).

Khi lease bị nhả giữa một thao tác nhiều bước (kéo, gõ), agent **không được** cố hoàn thành. Phải
dừng ở ranh giới an toàn: nhả chuột (`mouseReleased` với `buttons: 0`), rồi báo trong panel
`Paused — you took control`, rồi chờ.

Ghi chú đối chiếu: Claude in Chrome có đúng cơ chế này và gọi nó là **"shared-computer control lease"**
— *"pauses agent input while a person drives"* (xem `docs/claude-bundle-analysis.md`). Họ gặp cùng bài toán.

---

## 6. Tool surface (MCP)

Đặt tên theo *ý định*, không theo CDP method.

### Đọc
| Tool | Chức năng |
| --- | --- |
| `tabs_list` | Liệt kê tab (id, title, url, group) |
| `tabs_select` | Chọn tab làm target (không đổi foreground của user) |
| `page_snapshot` | **Accessibility tree** → outline có `[eN]` ref + role/name. Không lọc bằng `checkVisibility` |
| `page_screenshot` | Chụp tab (cần `activeTab` hoặc quyền đã grant) |
| `page_frames` | Liệt kê frame; mỗi origin của frame cần grant riêng |

### Hành động
| Tool | Chức năng |
| --- | --- |
| `page_navigate` | Mở URL / back / forward / reload |
| `page_click` | Click tại element ref **hoặc toạ độ** — qua `Input.dispatchMouseEvent`, trusted |
| `page_type` | Gõ text; refuse field nhạy cảm |
| `page_key` | Gửi phím (Enter, Tab, Escape…) |
| `page_drag` | Kéo thả / vẽ nét: `mousePressed` → nhiều `mouseMoved` → `mouseReleased` |
| `page_scroll` | Cuộn theo toạ độ hoặc element |
| `page_find` | Tìm element theo tên/role, trả ref dùng được ngay — không cần snapshot |
| `page_get_text` | Đọc text của trang, không lấy giá trị field |
| `page_console` | Console + exception chưa bắt của document hiện tại |
| `page_mouse_down` / `page_mouse_up` | Giữ và nhả chuột riêng (kéo-thả nhiều lệnh); nhả tự động nếu lần gọi sau không phải nhả |
| `page_mouse_move` | Hover nhiều bước, cho menu/tooltip chỉ mở khi di chuột |
| `page_hold_key` | Giữ phím rồi luôn nhả, trần 5 s |
| `page_cursor_position` | Con trỏ agent đang ở đâu (chỉ đọc, không điều khiển) |
| `page_batch` | Nhiều action trong một lần gọi, kiểm lease từng bước, confirm một lần cho submit |
| `update_plan` | Hiện kế hoạch trong panel — chỉ hiển thị, không đổi quyền hạn |
| `resize_window` | Đổi kích thước cửa sổ, **không** đổi vị trí |
| `zoom` | Đặt mức zoom trang |
| `page_dialog` | Đọc dialog của trang (`alert`/`confirm`/`prompt`), hoặc **arm** câu trả lời cho dialog kế tiếp |

### Quản lý
| Tool | Chức năng |
| --- | --- |
| `tabs_create` | Mở tab nền **thuộc task**, tự gom vào group agent |
| `tabs_close` | Chỉ đóng tab task-owned |
| `group_create/update` | Tạo/đổi tên-màu group agent |

### Nguyên tắc cho mọi action tool
1. Trả về `snapshotId` / `documentId`; handle cũ **fail closed**, không đoán.
2. Sau mỗi thao tác thay đổi DOM → yêu cầu snapshot lại.
3. Timeout đóng prompt; một call đã báo fail thì **không chạy muộn** kể cả user click Allow sau đó.
4. **Overlay không phải tool.** Model không được bật/tắt/di chuyển con trỏ bằng lệnh riêng. Overlay
   do daemon tự vẽ theo từng action tool — nếu để model điều khiển thì nó có thể giả vờ không hoạt động.

---

## 7. UX: view riêng + tab group

### 7.1 Side panel (view riêng)

Bố cục đề xuất:

```
┌─────────────────────────────────────────┐
│ ● Agent đang chạy          [Pause] [Stop]│
├─────────────────────────────────────────┤
│ Target: tab "Canva" (group Agent)        │
├─────────────────────────────────────────┤
│ Hành động gần đây                        │
│  ✔ đọc trang  canva.com        21:31     │
│  ✔ click "Templates"           21:31     │
│  ✖ chụp tab  canva.com   refused 21:32   │
├─────────────────────────────────────────┤
│ Sites                                    │
│  https://canva.com      this session [X] │
│  https://wikipedia.org  always       [X] │
└─────────────────────────────────────────┘
```

### 7.2 Tab group

- Mỗi session agent = **một group**, `color: "blue"`, `title: "Agent"` (hoặc tên task).
  (`plans/…/phase-01` chốt `blue` và đó là file thi hành; bản spec này từng ghi `purple`.)
- Tab agent mở tự vào group; tab user mở không bị đụng.
- User có thể thu gọn group để "ẩn việc agent đang làm" — đây chính là điểm ăn tiền so với việc
  agent lẫn vào tab của user.

### 7.3 Overlay whale blue + con trỏ riêng của agent — **bắt buộc**

Đây là yêu cầu cứng, không phải trang trí: **khi agent đang điều khiển Chrome, user phải nhìn thấy nó
đang điều khiển.** Overlay là ranh giới giữa "máy tự làm" và "tôi thấy máy làm gì".

#### 7.3.1 Bảng màu: whale blue

Màu chủ đạo là **whale blue** — xanh nước biển sâu, không phải xanh lá mint. Lý do chọn: nó đọc ra
"agent đang lái", không đọc ra "UI của trang", và không đụng tới bảng màu mặc định của Chrome hay của
phần lớn site.

| Token | Giá trị | Dùng cho |
| --- | --- | --- |
| `WHALE` | `#0C5C8C` / `rgb(12 92 140)` | viền khung, nền badge, thân con trỏ, ring |
| `WHALE_DEEP` | `#063654` / `rgb(6 54 84)` | outline con trỏ (tách khỏi nền sáng) |
| `WHALE_SOFT` | `rgba(12, 92, 140, .42)` | viền trong 1px |
| `WHALE_GLOW` | `rgba(12, 92, 140, .17)` | inset glow 44px |
| `BADGE_FG` | `#FFFFFF` | chữ trên badge (tương phản **7.18:1** trên `WHALE`, đạt WCAG AAA) |

Không dùng xanh lá `#10B981` hay xanh mint: chúng va với trạng thái "thành công" mà nhiều app dùng,
nên user dễ đọc overlay thành thông báo tích cực của trang.

#### 7.3.2 Ba lớp hình ảnh

Khi agent hoạt động, trên tab đang là target, content script vẽ **một lớp phủ whale blue** gồm ba phần:

```
┌────────────────────────────────────────────────────────┐
│                                                        │  ← khung 3px #0C5C8C
│           ╭───────────────────────────────╮            │
│           │ Agent is controlling this tab │            │  ← badge, giữa cạnh trên
│           ╰───────────────────────────────╯            │
│                                                        │
│   ┌────────┐                                           │
│   │ Button │◄── agent cursor 22px + ring 34px          │  ← khớp đúng điểm click
│   └────────┘                                           │
│                                                        │
│                                                        │
└────────────────────────────────────────────────────────┘
```

Ba lớp độc lập: tắt con trỏ thì khung + badge vẫn còn, nên user luôn biết tab đang bị điều khiển kể
cả khi agent không di chuyển chuột.

| Lớp | Hình dạng | Vai trò |
| --- | --- | --- |
| **Khung** | viền 3px `#0C5C8C` + inset glow 44px | Cho biết *tab này* đang bị agent điều khiển, thấy được cả khi ở rìa màn hình |
| **Badge** | pill `#0C5C8C`, chữ trắng 600 12px, giữa cạnh trên | Nói rõ **ai** đang điều khiển. Đổi chữ theo trạng thái (§7.3.4) |
| **Con trỏ** | mũi tên `#0C5C8C` viền `#063654`, 22×22 + ring 34px | Cho biết agent **đang chạm vào đâu**, khớp từng pixel với điểm click thật |

#### 7.3.3 Ngôn ngữ: tiếng Anh

**Toàn bộ chữ do overlay vẽ ra là tiếng Anh**, không phụ thuộc ngôn ngữ của trang và không phụ thuộc
ngôn ngữ UI của extension:

| Chuỗi | Nội dung |
| --- | --- |
| idle / đang chạy | `Agent is controlling this tab` |
| chờ grant | `Waiting for your permission — canva.com` |
| chờ xác nhận submit | `Waiting for you to confirm send` |
| tạm dừng | `Paused` |
| mất kết nối | `Agent disconnected` |

Quy tắc:

- **Không** dịch theo `navigator.language` — overlay là nhãn an toàn, phải đọc được như nhau ở mọi máy.
- **Không** lấy chữ từ trang (`document.title`, tên nút…) để ghép vào badge. Chỉ ghép **hostname** đã
  lấy từ origin đã được grant, và phải escape.
- Viết hoa chữ đầu câu, không viết hoa toàn bộ, không dùng dấu chấm than.
- Câu ngắn nhất có thể nói đúng sự thật: chủ thể là `Agent`, hành động ở hiện tại tiếp diễn.
- Nếu sau này cần bản địa hoá: chỉ dịch **sau** khi đã có bản tiếng Anh ổn định, và phải giữ nguyên
  màu — ngôn ngữ đổi, tín hiệu thị giác không đổi.

#### 7.3.4 Toạ độ: cùng hệ với input thật

Đây là điểm kỹ thuật quan trọng nhất. Con trỏ overlay và `Input.dispatchMouseEvent` **phải dùng chung
một hệ toạ độ** — CSS pixel so với viewport, góc trên-trái là `(0,0)`:

```js
// background: dispatch và lái con trỏ bằng CÙNG một cặp toạ độ
await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
  type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
});
await chrome.tabs.sendMessage(tabId, { type: 'agent-cursor', x, y, pressed: true });
```

Nếu hai bên lệch hệ toạ độ (DPR, zoom trang, scroll offset, frame offset) thì user sẽ thấy
"con trỏ ở một chỗ, click xảy ra ở chỗ khác" — tệ hơn là không có con trỏ.

Quy tắc:
- Luôn `position: fixed`, không phải `absolute` — miễn nhiễm scroll.
- Không nhân DPR: CDP và CSS cùng đơn vị.
- Trong iframe: cộng offset của frame vào toạ độ trước khi gửi, overlay vẫn chỉ nằm ở top frame.

#### 7.3.4b Tooltip hành động

Con trỏ nói **ở đâu**; tooltip nói **đang làm gì**. Gắn ngay cạnh con trỏ, tiếng Anh, biến mất sau
~1.4 s hoặc khi action kết thúc:

| Hành động | Tooltip |
| --- | --- |
| `page_click` | `Click "Press me"` (tên element từ `page_snapshot`) |
| `page_type` | `Type 12 chars` — **không bao giờ** hiện text đã gõ |
| `page_scroll` | `Scroll down 500px` |
| `page_key` | `Press Enter`, `Press Shift+Tab` |
| `page_drag` | `Drag` |
| `page_batch` (phase 12) | `Batch 3/10` |

Quy tắc:

- **Không chặn click**: `pointer-events: none`, nằm trong closed shadow root như mọi thứ khác.
- **Không ra ngoài viewport**: gần cạnh phải/dưới thì lật sang phía còn lại.
- **Không sống lâu hơn action**: pause thì biến mất ngay, vì "đang bấm" mà agent đã dừng là nói sai.
- **Không lặp lại nội dung trang**: chỉ tên element đã có trong snapshot, cắt còn 28 ký tự.

Kiểm chứng: `npm run test:tooltip` — 5 gate, gồm cả "tooltip không nuốt click" và "tooltip không
nằm ngoài màn hình ở góc dưới-phải".

#### 7.3.5 Trạng thái hình ảnh

| Trạng thái | Khung | Badge (tiếng Anh) | Con trỏ |
| --- | --- | --- | --- |
| Agent đang chạy | `#0C5C8C` đặc | `Agent is controlling this tab` | hiện, di chuyển theo hành động |
| Đang bấm | `#0C5C8C` đặc | `Agent is controlling this tab` | ring `scale(.72)`, opacity 1 |
| Chờ user duyệt grant | `#0C5C8C` mờ 45%, nhịp thở | `Waiting for your permission — canva.com` | đứng yên, mờ 40% |
| Chờ user xác nhận submit | `#B45309` hổ phách | `Waiting for you to confirm send` | đứng yên |
| User bấm Pause | `#6B7280` xám | `Paused` | ẩn |
| Lỗi / mất kết nối | `#B91C1C` đỏ | `Agent disconnected` | ẩn |
| Agent xong | fade out 300ms | — | fade out |

Whale blue **không** được dùng cho trạng thái lỗi hoặc cảnh báo — nếu mọi thứ đều whale blue thì user
học cách phớt lờ nó. Chỉ bốn màu, mỗi màu một nghĩa:

| Màu | Nghĩa |
| --- | --- |
| `#0C5C8C` whale blue | agent đang hoạt động bình thường |
| `#B45309` amber | đang chờ **bạn** hành động (grant, confirm) |
| `#6B7280` grey | đã dừng theo lệnh của bạn |
| `#B91C1C` red | agent không còn kết nối — không nên tin trạng thái trang |

#### 7.3.6 Cách lái overlay (bẫy đã gặp thật)

Content script chạy trong **ISOLATED world**. Background **không** chạm được vào object của nó bằng
`Runtime.evaluate` — đây là lỗi tôi đã gặp khi làm probe: `move()` im lặng không chạy, con trỏ kẹt
ở `(0,0)`.

Đúng phải là:

```js
// ❌ sai: Runtime.evaluate chạy ở main world, không thấy biến của isolated world
await cdp('Runtime.evaluate', { expression: 'window.__agentOverlay.move(x, y)' });

// ✅ đúng: content script lắng nghe message
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== 'agent-cursor') return;
  api.move(msg.x, msg.y);
  msg.pressed ? api.press() : api.release();
});
```

Gửi bằng `chrome.tabs.sendMessage(tabId, { type: 'agent-cursor', ... })`. Toạ độ và trạng thái đi
kèm một message duy nhất để con trỏ không bao giờ lệch pha với cú click.

#### 7.3.7 Cách ly: page không chạm được overlay

Overlay phải **không thể** bị trang can thiệp, và **không thể** chặn input của user.

```js
const host = document.createElement('div');
host.style.pointerEvents = 'none';        // host cũng phải none, không chỉ con
host.setAttribute('aria-hidden', 'true');
const root = host.attachShadow({ mode: 'closed' });   // page thấy shadowRoot === null
```

Bốn lớp bảo vệ:

| Lớp | Chống được gì |
| --- | --- |
| ISOLATED world | Page JS không đọc/ghi được biến của content script |
| `closed` shadow root | Page không `querySelector` vào trong, không đổi CSS |
| `pointer-events: none` (host **và** con) | Overlay không nuốt click/hover của user |
| `all: initial` + `z-index: 2147483647` | Page CSS không kế thừa vào, không đè lên |

#### 7.3.8 Chuyển động con trỏ

Con trỏ phải **đi** tới đích, không nhảy. Nhảy làm user mất dấu; đi chậm làm thao tác lê thê.

```
điểm hiện tại ──────► đích
   |                    |
   └── rAF, ease-out, 1px/ms, tối đa 220ms
       đường cong nhẹ (quadratic), không tuyến tính
```

Quy tắc:
- `requestAnimationFrame`, chỉ `transform` + `opacity` — không đụng layout property.
- Thời gian tỉ lệ khoảng cách, **trần 220ms**; khoảng cách > 800px thì tăng tốc thay vì kéo dài.
- Idle > 2s thì lần di chuyển sau nhảy thẳng (tránh con trỏ bò ngang màn hình vô cớ).
- Tôn trọng `prefers-reduced-motion: reduce` → tắt glide, chỉ fade.
- Tab bị ẩn (`document.hidden`) → dừng rAF, đặt vị trí cuối cùng khi quay lại.

#### 7.3.9 Trường hợp biên

| Tình huống | Xử lý |
| --- | --- |
| Trang fullscreen | `z-index` không thắng top layer → **phải append overlay vào chính element fullscreen**, không phải `documentElement` |
| iframe | Overlay chỉ ở top frame; toạ độ trong iframe cộng offset trước khi gửi |
| `chrome://`, Web Store | Agent không chạm được → không có overlay, và panel phải nói rõ lý do |
| Tab nền | Overlay **vẫn tồn tại** để user chuyển sang xem được; animation tạm dừng |
| Nhiều tab cùng task | Overlay chỉ hiện trên tab đang là target, không phải mọi tab trong group |
| Trang có `z-index` cực đại | Overlay dùng `2147483647`; nếu vẫn thua thì ghi log và báo trong panel |
| User zoom trang | Toạ độ CDP đã tính theo layout viewport, khớp tự động |
| Overlay bị gỡ (SPA re-render `documentElement`) | Dùng `MutationObserver` trên `documentElement`, chèn lại |

#### 7.3.10 Không được giả làm UI của trang

Rủi ro thật: một overlay trông giống nút bấm của trang có thể bị dùng để lừa user. Vì vậy:

- Con trỏ là **glyph riêng** của extension, không phải con trỏ hệ điều hành, không phải cursor CSS.
- Badge luôn hiện, luôn nói agent đang làm gì — không bao giờ để user đoán.
- Overlay **không bao giờ** vẽ hộp thoại, nút, hay field giả trong vùng nội dung trang.
- Overlay không nhận input, nên không thể bị dùng làm proxy clickjacking.

#### 7.3.11 Không tắt được — chỉ giảm

Vì mục đích là minh bạch, overlay **không có tuỳ chọn tắt hẳn**. Chỉ có:

- `Giảm chuyển động` (glide → fade)
- `Thu nhỏ badge` (giữ nguyên khung + con trỏ)

Đây là quyết định có chủ ý: một agent điều khiển trình duyệt mà user không thấy thì không nên tồn tại.

#### 7.3.12 Kiểm chứng

Đã dựng extension probe và chạy thật (chi tiết: `docs/verification.md` §Overlay):

```json
{ "step": "overlay-host",      "present": true }
{ "step": "pointer-events",    "hostPe": "none", "pe": "none" }
{ "step": "click-through",     "before": 0, "after": 1 }
{ "step": "page-cannot-reach", "shadow": "closed(no access)" }
{ "step": "ui-state", "ui": {
    "label":           "Agent is controlling this tab",
    "badgeBg":         "rgb(12, 92, 140)",
    "badgeColor":      "rgb(255, 255, 255)",
    "frameBorder":     "rgb(12, 92, 140)",
    "cursorTransform": "translate3d(98px, 165px, 0px)",
    "lang":            "en"
} }
```

Bốn điểm được xác nhận bằng số đo, không phải bằng mắt:

| Điều cần chứng minh | Bằng chứng |
| --- | --- |
| Màu đúng whale blue | `badgeBg` và `frameBorder` đều `rgb(12, 92, 140)` = `#0C5C8C` |
| Chữ tương phản | trắng trên `#0C5C8C` = **7.18:1** (tính bằng công thức WCAG), đạt AAA |
| Chữ là tiếng Anh | `label: "Agent is controlling this tab"`, trang test để `lang="en"` |
| Con trỏ đúng chỗ | `cursorTransform: translate3d(98px, 165px, 0)` — trùng tâm nút |

Ảnh chụp `docs/proof-overlay-cursor.png`: khung whale blue quanh viewport, badge
"Agent is controlling this tab", con trỏ whale blue + ring nằm **đúng trên nút** mà agent bấm, và
trang vẫn nhận được click (bộ đếm 0 → 1).

#### 7.3.13 Đo độ linh hoạt thật: vẽ con mèo bằng chuột agent

Test riêng, đầy đủ số đo: `docs/cursor-flex-test.md`. Tóm tắt:

Agent vẽ một **con mèo ngồi — 24 nét, 915 điểm** lên canvas chỉ bằng `Input.dispatchMouseEvent`,
con trỏ overlay chạy song song ở cùng toạ độ. Đo mỗi frame khoảng lệch giữa điểm ra lệnh và
điểm con trỏ đang được vẽ:

| Chế độ | Lệch trung bình | p50 | p95 | fps | Frame rơi |
| --- | --- | --- | --- | --- | --- |
| `glide` (nội suy) | 7.40 px | 4.05 px | 21.41 px | 119.0 | 0 / 1266 |
| `immediate` (gán thẳng) | **0.00 px** | 0.00 | 0.00 | 119.0 | 0 / 174 |

Kết quả: 25 pointerdown / 1041 pointermove / 25 pointerup, `isTrusted: true` cả 25 lần, 0 sự kiện
`buttons: 0` lọt qua, 15 958 pixel tối. Ảnh: `proof-agent-cursor-cat.png`,
`proof-agent-cursor-cat-spiral.png` — chụp canvas qua `Page.captureScreenshot`, không phải
screenshot màn hình.

Kết luận đưa vào thiết kế: **glide không phải mặc định cho mọi thứ.** Trong lúc đang vẽ/kéo,
con trỏ phải dùng `immediate` để dính vào đầu nét — lệch 4 px (p50) đã thấy sai, p95 24 px thì
lệch gần một thân con trỏ. Glide chỉ đúng khi di chuyển giữa hai mục tiêu xa nhau.

Đề xuất: overlay chọn chế độ **theo loại action** — không theo tuỳ chọn user, không theo lệnh model.

### 7.4 Quan hệ giữa overlay, panel và tab group

Ba thứ này trả lời ba câu hỏi khác nhau, và phải luôn khớp nhau:

| Câu hỏi của user | Thứ trả lời |
| --- | --- |
| "Tab nào đang bị điều khiển?" | Tab group (màu + tên) |
| "Trong tab này agent đang chạm vào đâu?" | Overlay + con trỏ |
| "Nó đã làm gì, và tôi dừng ở đâu?" | Side panel (log + Pause) |

Nếu lệch nhau — ví dụ panel nói "Target: Canva" trong khi user đang nhìn tab khác — thì overlay phải
nói rõ tab nào đang là target. Đây chính là lỗi đã gặp ở chromewhale và cần tránh.

---

## 8. Bằng chứng kiểm chứng

Chạy trên **Chrome for Testing 151.0.7922.34**, extension MV3 tự viết, profile tạm, extension load qua
`--load-extension`. Không phải suy luận từ tài liệu — đây là output thật.

| Bước | Kết quả |
| --- | --- |
| `chrome.debugger.attach({tabId}, "1.3")` | ✅ `attached` |
| `Accessibility.getFullAXTree` | ✅ 43 node (trang lỗi) / 4 node (trang canvas) |
| `Input.dispatchMouseEvent` × (press + 4 move + release) | ✅ `dispatched-mouse` |
| Kiểm tra canvas sau khi dispatch | ✅ `{ darkPixels: 2802, strokes: 2, trusted: [true, true] }` |
| `chrome.tabs.group` + `tabGroups.update` | ✅ `gid=1531232043, title="Agent", color="purple"` |
| Ảnh chụp cửa sổ | ✅ tab group tím "Agent" hiện trên tab strip; nét vẽ hiện trên canvas |
| Infobar "being debugged" | ⚠️ **không thấy** trên build này — cần verify lại trên stable 159 |
| Overlay whale blue + con trỏ agent | ✅ xem §7.3.12 — đo được `rgb(12,92,140)`, click xuyên qua `0→1`, shadow `closed` |
| Vẽ con mèo bằng chuột agent (915 điểm, 24 nét) | ✅ xem §7.3.13 — `isTrusted` cả 25 lần nhấn, glide lệch p50 4.05 px, immediate lệch 0.00 px, 0 frame rơi |

Đối chứng: cùng một trang canvas, cách DOM-click của chromewhale **không tạo được nét**;
cách CDP tạo được ngay lần đầu.

**Chưa kiểm chứng (phải làm trước khi hứa):**
- Trên **Chrome stable 159** (bản user đang dùng), không phải For Testing.
- Tab group + side panel cùng lúc trong một extension thật.
- Native messaging host trên stable.
- Hành vi khi user mở DevTools trùng tab.

---

## 9. Rủi ro & giới hạn

| Rủi ro | Mức | Ghi chú |
| --- | --- | --- |
| Một debugger / tab | Cao | DevTools mở → attach fail. Bắt lỗi, báo user đóng DevTools |
| MV3 service worker bị suspend | Cao | Phải giữ state trong `chrome.storage`, re-attach khi wake. Debugger attach **không** sống qua suspend |
| `chrome://` & Web Store | Cố định | Không thể vượt. Thiết kế phải chấp nhận |
| Infobar | Trung bình | Chưa xác nhận trên stable; nếu có thì là chi phí UX thật |
| Chrome Web Store policy | Trung bình | Extension dùng `debugger` + `<all_urls>` thường bị review gắt; có thể phải phát hành unpacked |
| Tab group bị user đổi tay | Thấp | Lắng nghe `tabGroups.onUpdated`, tôn trọng thay đổi của user |
| Prompt injection | Cao | Envelope + không bao giờ thực thi chỉ dẫn trong page text |
| Chi phí CDP | Thấp | `Accessibility.getFullAXTree` trên trang lớn rất nặng → cắt theo depth/node budget |
| **Overlay bị trang che khuất** | Trung bình | `z-index` max thua top layer (fullscreen) → phải append vào element fullscreen |
| **Con trỏ lệch toạ độ click** | Cao | DPR / zoom / scroll / frame offset sai → user thấy click ở chỗ khác. Test bắt buộc |
| **Overlay gây hiểu nhầm là UI trang** | Cao | Glyph riêng, badge luôn hiện, không vẽ nút/hộp thoại giả trong nội dung trang |
| **Overlay bị gỡ bởi SPA** | Thấp | `MutationObserver` trên `documentElement`, chèn lại |
| **Overlay nuốt input của user** | Cao | `pointer-events: none` trên **host và mọi con**; test click xuyên qua ở M2 |
| **Input user chen vào giữa thao tác agent** | **Cao** | Control lease (§5.4). Không xử lý thì drag/type/hover bị hỏng — đã tái hiện được |
| **`isTrusted` không phân biệt được agent với người** | Cao | CDP tạo event `isTrusted: true`. Phải dùng cờ nội bộ + đối chiếu toạ độ + tín hiệu `buttons` |

---

## 10. Lộ trình

| Mốc | Nội dung | Tiêu chí xong |
| --- | --- | --- |
| **M0** — spike | Extension tối thiểu: attach, AX tree, Input dispatch, tab group, **overlay + con trỏ** | Đã xong (xem §8, §7.3.10) |
| **M1** — daemon | MCP server + HTTP/SSE bridge + pairing HMAC + origin gate | Agent gọi được `tabs_list`, `page_snapshot`, `page_click` |
| **M2** — view & lease | Side panel: trạng thái, log, Pause. Overlay đầy đủ: 7 trạng thái, glide/immediate theo action. **Control lease (§5.4)** | User thấy agent đang làm gì; con trỏ khớp click; agent tự nhả khi user chạm vào |
| **M3** — an toàn | Grant theo origin, refuse field nhạy cảm, confirm submit, audit log | Không thể gõ vào password/OTP/thẻ; mọi action có log |
| **M4** — hoàn thiện | `page_drag`, screenshot, `update_plan`/`read_console_messages`, đóng gói | Chạy ổn trên Chrome stable của user |

Nguyên tắc: **mỗi mốc phải verify trên Chrome stable thật**, không chỉ For Testing.

---

## 11. Cấu trúc repo đề xuất

```
chrome-agent-shell/
├── README.md                  ← spec này
├── docs/
│   ├── verification.md        ← log kiểm chứng, ảnh chụp
│   └── security-model.md      ← mô hình đe doạ chi tiết
├── extension/                 ← MV3, không build step (ES modules)
│   ├── manifest.json
│   ├── src/
│   │   ├── background.js      ← debugger, AX tree, Input, tabGroups
│   │   ├── panel.js           ← side panel UI
│   │   ├── overlay.js         ← content script: highlight
│   │   ├── policy.js          ← field nhạy cảm, origin gate (pure, test được)
│   │   ├── bridge.js          ← SSE + HMAC
│   │   └── install.js         ← native messaging host installer
│   └── media/
├── daemon/                    ← Node ≥22, không deps
│   ├── mcp/server.mjs
│   ├── bridge.mjs
│   ├── pairing.mjs
│   └── policy.mjs
├── shared/                    ← types & hằng số dùng chung
└── tests/
    ├── policy.test.mjs
    ├── bridge.test.mjs
    └── e2e/cdp.spec.mjs       ← Playwright + extension thật
```

---

## 12. Đối chiếu với Claude for Chrome — đọc từ bundle thật

Bundle **Claude 1.0.112** (`fcoeoabgfenejglbffodgkkbkcdhcgfn`) đã được tải từ Web Store update
service, giải nén và đọc. Xem `docs/claude-bundle-analysis.md` để có log đầy đủ.

**Kết luận: kiến trúc trong spec này trùng khớp với cách Claude for Chrome thật sự làm.**
Không phải suy đoán nữa — đây là những gì có trong manifest và code của họ.

| Thành phần | Claude for Chrome (thật) | chrome-agent-shell |
| --- | --- | --- |
| `debugger` permission | ✅ có | ✅ có |
| `tabGroups` | ✅ có (`Color.ORANGE`) | ✅ `purple` |
| `sidePanel` | ✅ có | ✅ có |
| `nativeMessaging` | ✅ có | ✅ có |
| `host_permissions` | `<all_urls>` | `<all_urls>` |
| Điều khiển input | `Input.dispatchMouseEvent` / `dispatchKeyEvent` / `insertText` | giống |
| Đọc trang | **DOM walker tự viết**, không phải `Accessibility.getFullAXTree` | cùng cách |
| Ref model | `__claudeElementMap` + WeakRef, `[eN]` | cùng cách |
| Screenshot | `Page.captureScreenshot` + `Page.startScreencast` | `page_screenshot` |
| Focus | `Emulation.setFocusEmulationEnabled` | nên thêm |
| Transport | **Cloud** (`claude.ai`), không loopback | **Loopback daemon** |

### 12.1 Ba điểm khác biệt có chủ đích

**a) Transport.** Claude in Chrome **không có loopback nào** — panel nói chuyện với `claude.ai`
qua `externally_connectable`. Đây là lựa chọn của họ vì agent chạy trên cloud.
Spec này chọn loopback vì agent chạy local (Codewhale), và vì không muốn page content đi qua
một server từ xa. Cả hai đều hợp lý cho mục đích riêng.

**b) Tab group.** Họ dùng `Color.ORANGE`, gắn group theo **domain**, có `memberStates: Map`,
`collapsed:false`, và **idle timeout 30 phút** (`18e5` ms) với key `shared-tabs-idle`.
Spec này nên học: gom theo domain thay vì một group khổng lồ, và có idle cleanup.

**c) Cursor motion.** Bundle có `cursor-motion.iife.js` + `agent-visual-indicator.js`, và trong
`dispatchMouseEvent` có `glideMaxMs`, `jumpAfterIdleS`, `presenceAsked` — họ **animate con trỏ**
để trông giống người thật. Spec này chưa có; nên thêm như tuỳ chọn, kèm ghi chú trung thực rằng
mục đích là UX (user thấy agent đang làm gì), không phải né phát hiện bot.

### 12.2 Điều đáng chú ý nhất: họ cũng dùng DOM walker

File tên `accessibility-tree.js` nhưng **không gọi CDP `Accessibility.getFullAXTree`**. Nó tự viết
`__generateAccessibilityTree` — chính xác họ cũng lọc DOM bằng `checkVisibility({checkOpacity,
checkVisibilityCSS})` cộng fallback `offsetWidth>0 && offsetHeight>0`.

Nghĩa là: **lỗi "snapshot trả rỗng" mà chromewhale gặp là rủi ro có thật với cả Claude in Chrome**.
Điều cứu họ là `debugger` permission — khi DOM walk thiếu, agent vẫn còn `computer` tool để click
theo toạ độ + `Page.captureScreenshot` để nhìn. Đây là bài học thiết kế quan trọng nhất:
**đừng bao giờ để chỉ có một đường quan sát.**

### 12.3 Tool surface thật của họ

```
computer            click, double_click, right_click, middle_click, mouse_move,
                    left_click_drag, left_mouse_down, left_mouse_up, type, key,
                    hold_key, scroll, screenshot, zoom, drag, batch, cursor_position
read_page           find        form_input      get_page_text
navigate            tabs_context_mcp   tabs_create_mcp   tabs_close_mcp
update_plan         read_console_messages
resize_window       zoom        upload_image    gif_creator
shortcut            browser_batch
```

Đáng học: `update_plan` (agent công bố kế hoạch cho user thấy trong panel), `read_console_messages`
(bắt lỗi JS khi trang hỏng), `shortcut` (chạy macro đã lưu), `gif_creator` (xuất GIF quá trình làm việc).

### 12.4 Giới hạn của việc đọc bundle

Code đã **minify**, không có source map công khai. Đọc được: manifest, tên tool, tên CDP method,
hằng số, cấu trúc dữ liệu. **Không** đọc được: logic nghiệp vụ đầy đủ, prompt hệ thống, thiết kế
state machine.

Về pháp lý: đọc bundle công khai để hiểu **giao diện và kiến trúc** là hợp pháp ở nhiều nơi cho mục
đích interoperability. **Không copy code** — bundle thuộc bản quyền Anthropic, và code minified
không phải dạng dùng lại được. Spec này chỉ học *mô hình*, không lấy *implementation*.

---

## 13. Việc cần quyết trước khi code

1. **Phát hành:** Web Store (review gắt vì `debugger`) hay unpacked tự cài?
2. **Agent host:** chỉ Codewhale, hay MCP client bất kỳ?
3. **Daemon:** Node thuần không dependency (giống chromewhale) hay dùng framework?
4. **Tên project:** `chrome-agent-shell` là tạm — đổi được.

---

## Phụ lục A — đoạn code đã verify

Extension tối thiểu, đã chạy đúng (`sw.js`):

```js
const tabId = (await chrome.tabs.query({ url: 'http://127.0.0.1:*/*' }))[0].id;

await chrome.debugger.attach({ tabId }, '1.3');
await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable', {});

const ax = await chrome.debugger.sendCommand({ tabId }, 'Accessibility.getFullAXTree', {});

// vẽ một nét: press → move… → release
await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
  type: 'mousePressed', x: X0, y: Y0, button: 'left', buttons: 1, clickCount: 1,
});
for (const [x, y] of rest) {
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved', x, y, button: 'left', buttons: 1,
  });
}
await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
  type: 'mouseReleased', x: XN, y: YN, button: 'left', buttons: 0, clickCount: 1,
});

// gom tab vào group
const gid = await chrome.tabs.group({ tabIds: [tabId] });
await chrome.tabGroups.update(gid, { color: 'purple', title: 'Agent' });
```

`manifest.json`:

```json
{
  "manifest_version": 3,
  "permissions": ["debugger", "tabs", "tabGroups", "scripting", "activeTab", "storage"],
  "host_permissions": ["<all_urls>"],
  "background": { "service_worker": "sw.js", "type": "module" }
}
```

## Phụ lục B — nguồn

- `chrome.debugger` API — <https://developer.chrome.com/docs/extensions/reference/api/debugger>
- `chrome.tabGroups` API — <https://developer.chrome.com/docs/extensions/reference/api/tabGroups>
- `chrome.sidePanel` API — <https://developer.chrome.com/docs/extensions/reference/api/sidePanel>
- Chrome 136 chặn remote debugging trên profile mặc định —
  <https://developer.chrome.com/blog/remote-debugging-port>

---

## 14. Trạng thái thi hành

Plan thi hành: [`plans/20261212-2140-build-extension/plan.md`](plans/20261212-2140-build-extension/plan.md).
`plan.md` là mục lục, các `phase-*.md` là thẩm quyền thi hành.

| Tài liệu | Nội dung |
| --- | --- |
| `docs/stable-verification.md` | lần chạy gate cuối trên Chrome stable 159, kèm số đo |
| `docs/b3-diagnosis.md` | chẩn đoán bug snapshot rỗng, có bảng số đo |
| `docs/security-model.md` | mô hình đe doạ, giới hạn `<all_urls>`, danh sách "không bao giờ" |
| `docs/release.md` | đóng gói, cài unpacked, rủi ro Web Store, gỡ cài |
| `daemon/README.md` | giao thức bridge, pairing, job flow, audit |

Lệnh:

```sh
npm test              # unit: predicate, envelope, pairing, bridge, schema
npm run test:gates    # toàn bộ gate trên Chrome for Testing
npm run test:stable   # toàn bộ gate trên Chrome stable của user
node scripts/build.mjs
```
