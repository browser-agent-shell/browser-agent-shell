---
plan: build-extension
slug: 20261212-2140-build-extension
status: implemented
created: 2026-12-12
project: chrome-agent-shell
root: ~/Self-Works/chrome-agent-shell
mode: auto
phases: 9
estimated_effort: 3-4 weeks (solo, part-time)
authority: plan.md is the index; phase files are execution authority
---

# Plan: build chrome-agent-shell

Mục tiêu: một bộ extension cho Chrome, cho phép AI agent điều khiển **trình duyệt cá nhân của user**
(đã đăng nhập sẵn), có **side panel riêng** để user thấy agent đang làm gì, **tab group riêng** cho
các tab agent mở, và **overlay whale blue + con trỏ riêng** để user nhìn thấy agent chạm vào đâu.

Không phải làm lại từ đầu: kiến trúc đã được kiểm chứng chạy thật (§1). Plan này là đường đi
từ "probe đã chạy" tới "extension dùng được hằng ngày trên Chrome stable".

---

## 1. Trạng thái xuất phát — cái gì đã có thật

| Hạng mục | Trạng thái | Bằng chứng |
| --- | --- | --- |
| `chrome.debugger` cấp CDP trên profile thật | ✅ chạy | `docs/verification.md` — `attached` |
| `Input.dispatchMouseEvent` tạo trusted event | ✅ chạy | `isTrusted: true` × 25 |
| `Page.captureScreenshot` với `clip` | ✅ chạy | `docs/proof-agent-cursor-cat.png` |
| `chrome.tabs.group` + `tabGroups.update` | ✅ chạy | gid + `color: blue` |
| Overlay whale blue, không chặn click | ✅ chạy | click-through `0 → 1` |
| Con trỏ overlay bám điểm click | ✅ chạy | glide p50 4.05 px, immediate 0.00 px |
| Vẽ hình bằng chuột agent | ✅ chạy | 24 nét / 915 điểm |
| Kiến trúc đối chiếu Claude in Chrome | ✅ khớp | `docs/claude-bundle-analysis.md` |

Nghĩa là: **rủi ro kỹ thuật lớn nhất đã bị loại bỏ.** Plan này không phải "liệu có làm được không"
mà là "làm cho đúng và đủ".

---

## 2. Ba bug đã biết, phải sửa trong plan này

### B1 — Vòng tròn con trỏ lệch đúng 2 px mỗi trục

Đo được (2026-12-12, `docs/probe-ring-alignment.mjs`):

```
target (650, 520)  →  ring center (652, 522)     lệch dx +2, dy +2
ring bounding box  →  38 × 38  (khai báo 34 × 34)
```

Nguyên nhân: `border: 2px` cộng **ra ngoài** `width: 34px` (default `box-sizing: content-box`),
nên hộp thật rộng 38 px, trong khi `margin: -17px` vẫn căn theo 34 → tâm lệch đúng bề rộng border.

Sửa: `box-sizing: border-box` trên ring **và** trên mọi phần tử overlay có border. Thêm assertion
tự động: `|ring.center - target| < 0.5 px` cho 5 toạ độ mẫu, fail CI nếu vượt.

Đo lại được bất cứ lúc nào: `node docs/probe-ring-alignment.mjs`. Kết quả thô:
`docs/probe-output/ring-alignment.json` — cả 3 mẫu đều lệch đúng `+2, +2`, hộp `38 × 38`.

Đây là bug **nhìn thấy được** — user đã báo đúng. Nó cũng chứng minh vì sao phải test bằng số đo
chứ không bằng mắt: 2 px là thứ mắt đọc ra "lệch" nhưng không nói được lệch bao nhiêu.

### B2 — Hai con chuột giẫm nhau

Đo được: 90 move từ CDP → `buttons: 1` cả 90; 10 move từ chuột OS thật → `buttons: 0` cả 10.
Harness ngây thơ vẽ cả hai → nét bị bẻ thành chùm toả (`docs/proof-two-cursors.png`).

Chưa có cơ chế nào trong extension ngăn việc user và agent cùng lái một tab. Đây là **lỗi sản phẩm**,
không phải lỗi test. Cần control lease (Phase 04).

### B3 — Snapshot rỗng trên SPA

`page_snapshot` trên canva.com trả 12 link nav dù trang render đầy đủ; platform.deepseek.com trả
**0 element**. Nguyên nhân gốc **chưa xác định** — ứng viên: heuristic `checkVisibility` bỏ subtree,
hoặc container chính nằm trong shadow root đóng, hoặc trang render sau khi snapshot chạy.

Không được lặp lại lỗi đoán. Phase 02 có task **đo trước, sửa sau**, với ba giả thuyết và phép thử
phân biệt cho từng cái.

---

## 3. Kiến trúc đích

```
┌─────────────────────────────────────────────────────────────────────┐
│  Chrome của user (profile cá nhân, đã đăng nhập)                    │
│                                                                     │
│  ┌──────────────────────┐      ┌─────────────────────────────────┐  │
│  │ Side panel (MV3)     │      │ Service worker (MV3)            │  │
│  │ • trạng thái agent   │◄────►│ • chrome.debugger attach        │  │
│  │ • log action         │ port │ • Input.* (trusted)             │  │
│  │ • Pause / Stop       │      │ • Page.captureScreenshot        │  │
│  │ • Sites (grants)     │      │ • DOM walker → refs             │  │
│  └──────────────────────┘      │ • tabGroups                     │  │
│                                └──────────────┬──────────────────┘  │
│  ┌──────────────────────┐                     │                     │
│  │ Content script       │                     │ native messaging    │
│  │ • overlay whale blue │                     │                     │
│  │ • agent cursor       │                     │                     │
│  │ • lease detector     │                     │                     │
│  └──────────────────────┘                     │                     │
└───────────────────────────────────────────────┼─────────────────────┘
                                                │ stdio, framed JSON
                                 ┌──────────────▼─────────────────┐
                                 │ Daemon (Node ≥22, no deps)     │
                                 │ • MCP server (stdio)           │
                                 │ • loopback bridge + SSE        │
                                 │ • pairing HMAC                 │
                                 │ • policy + audit               │
                                 └──────────────┬─────────────────┘
                                                │ MCP
                                 ┌──────────────▼─────────────────┐
                                 │ Agent (Codewhale / MCP client) │
                                 └────────────────────────────────┘
```

Ba quyết định kiến trúc đã chốt, không bàn lại trong plan này:

1. **`chrome.debugger` là đường duy nhất** — Chrome 136+ bỏ qua `--remote-debugging-port` trên
   profile mặc định, nên không thể attach CDP từ ngoài.
2. **Tách daemon** — tool đi qua MCP thì được hưởng permission profile + approval prompt của agent;
   tool do extension đăng ký trực tiếp sẽ mang `ApprovalRequirement::Auto`.
3. **Loopback, không cloud** — khác Claude in Chrome (họ dùng `claude.ai`) vì agent ở đây chạy local.

---

## 4. Phase map

| Phase | Tên | Phụ thuộc | Có thể chạy song song với |
| --- | --- | --- | --- |
| [00](phase-00-scaffold.md) | Scaffold + verification harness | — | — |
| [01](phase-01-extension-core.md) | Extension core: attach, input, screenshot | 00 | 02 song song được |
| [02](phase-02-observation.md) | Observation: DOM walker, refs, stale | 00 | 01 song song được |
| [03](phase-03-overlay-cursor.md) | Overlay + agent cursor (sửa B1) | 01 | — |
| [04](phase-04-control-lease.md) | Control lease (sửa B2) | 01, 03 | 05 song song được |
| [05](phase-05-daemon-mcp.md) | Daemon + MCP + pairing | 01 | 04 song song được |
| [06](phase-06-side-panel.md) | Side panel UI | 03, 05 | 07 song song được |
| [07](phase-07-safety-policy.md) | Safety: grants, field nhạy cảm, confirm | 02, 05 | 06 song song được |
| [08](phase-08-harden-stable.md) | Hardening trên Chrome stable + đóng gói | tất cả | — |

Đường găng: `00 → 01 → 03 → 04 → 08`.

---

## 5. Verification gates

Mỗi phase phải qua gate của nó trước khi sang phase sau. Gate là **lệnh chạy được**, không phải
"đã kiểm tra bằng mắt".

| Gate | Lệnh | Điều kiện pass |
| --- | --- | --- |
| G-Align | `npm run test:overlay-align` | `|ring.center − target| < 0.5 px` cho 5 mẫu |
| G-Click | `npm run test:click-through` | counter tăng 1 mỗi click, overlay không chặn |
| G-Trusted | `npm run test:trusted` | `isTrusted === true` cho 100% input dispatch |
| G-Lag | `npm run test:cursor-lag` | immediate ≤ 0.5 px, glide p95 ≤ 30 px |
| G-Lease | `npm run test:lease` | input người → agent dừng trong ≤ 120 ms |
| G-Stale | `npm run test:stale-ref` | ref cũ fail closed, không click nhầm element |
| G-Sensitive | `npm run test:sensitive` | 0 lần gõ được vào password/OTP/cc |
| G-Isolation | `npm run test:shadow` | `host.shadowRoot === null` từ phía page |
| G-Stable | `npm run test:stable` | chạy trên Chrome stable, không phải For Testing |

Nguyên tắc: **mọi gate phải chạy trên Chrome stable thật** ở Phase 08, kể cả khi đã pass trên
For Testing ở các phase trước.

---

## 6. Rủi ro và cách chặn

| Rủi ro | Mức | Chặn bằng |
| --- | --- | --- |
| MV3 service worker bị suspend → mất debugger attach | **Cao** | Phase 01: state trong `chrome.storage`, re-attach có backoff, `chrome.alarms` giữ nhịp |
| DevTools mở trùng tab → attach fail | Cao | Phase 01: bắt `Another debugger is already attached`, báo user, không retry mù |
| `isTrusted` không phân biệt agent với người | Cao | Phase 04: cờ nội bộ + đối chiếu toạ độ + tín hiệu `buttons` |
| SPA che DOM → snapshot rỗng (B3) | Cao | Phase 02: đo 3 giả thuyết; luôn có đường dự phòng screenshot + click toạ độ |
| Web Store từ chối vì `debugger` + `<all_urls>` | Trung bình | Phase 08: phương án phát hành unpacked, tài liệu hoá |
| Overlay bị top layer (fullscreen) che | Trung bình | Phase 03: append vào element fullscreen |
| Prompt injection từ page text | Cao | Phase 07: envelope + không bao giờ thực thi chỉ dẫn trong page |
| Cursor lệch do DPR/zoom/iframe offset | Cao | Phase 03: G-Align trên 3 mức zoom và 1 iframe |

---

## 7. Ngoài phạm vi (chốt rõ để không trôi)

- Không hỗ trợ Firefox/Safari ở bản này.
- Không có agent cloud; mọi thứ chạy local.
- Không tự động submit form thanh toán, kể cả khi user yêu cầu.
- Không điều khiển `chrome://`, Chrome Web Store, trang extension.
- Không đồng bộ session giữa nhiều máy.
- Không OCR ảnh; đọc bằng DOM + AX.

---

## 8. Định nghĩa "xong"

Extension được coi là xong khi **tất cả** đúng:

1. Chạy trên Chrome stable của user, không cần `--load-extension` ngoài việc load unpacked một lần.
2. User mở side panel, thấy agent đang làm gì, bấm Pause dừng được ngay.
3. Agent mở tab → tab tự vào group "Agent"; user mở tab → không bị đụng.
4. Con trỏ overlay bám đúng điểm click trong sai số < 0.5 px (immediate) ở 100% và 150% zoom.
5. User di chuột giữa lúc agent đang kéo → agent dừng trong ≤ 120 ms và báo `Paused — you took control`.
6. Không gõ được vào password/OTP/thẻ, có test chứng minh.
7. Mọi gate G-* xanh trên Chrome stable.
8. `docs/` có log kiểm chứng của lần chạy cuối, không phải của probe cũ.

---

## 9. Bắt đầu từ đâu

```sh
cd ~/Self-Works/chrome-agent-shell
# Phase 00 tạo khung repo + harness; chạy theo phase-00-scaffold.md
```

Sau Phase 00, mỗi phase là một nhánh riêng, merge khi gate xanh.

---

## Phụ lục — tài liệu đã có trong repo

| Tệp | Dùng cho phase nào |
| --- | --- |
| `README.md` | spec đầy đủ, mọi phase đọc trước khi code |
| `docs/verification.md` | Phase 00 tái sử dụng làm baseline |
| `docs/cursor-flex-test.md` | Phase 03, 04 — số đo cursor + lease |
| `docs/claude-bundle-analysis.md` | Phase 02, 06 — đối chiếu quyền và tool surface |
| `docs/probe-cat-*.js/mjs` | Phase 00, 03 — harness chạy lại được |
| `docs/proof-two-cursors.png` | Phase 04 — bằng chứng bug B2 |
| `docs/probe-ring-alignment.mjs` | Phase 03 — script đo B1, chạy lại được |
| `docs/probe-output/ring-alignment.json` | Phase 03 — kết quả thô của B1 (3 mẫu, đều +2/+2) |

---

## 10. Trạng thái thi hành (cập nhật 2026-12-12)

| Phase | Trạng thái | Bằng chứng |
| --- | --- | --- |
| 00 scaffold | ✅ xong | `npm run test:gates` — smoke xanh trên Testing 151 và stable 159 |
| 01 extension core | ✅ xong | G-Trusted: 100/100 `isTrusted`, 89/89 drag `buttons: 1`, 0 `buttons: 0` |
| 02 observation | ✅ xong | `docs/b3-diagnosis.md` có số đo; G-Stale + snapshot-spa xanh |
| 03 overlay + cursor | ✅ xong | G-Align 0.00 px @ 5 điểm × 3 zoom; B1 tái hiện đúng +2/+2 |
| 04 control lease | ✅ xong | G-Lease: YIELDED 67 ms, dừng giữa nét, 0 segment ngoại lai |
| 05 daemon + MCP | ✅ xong | `tests/e2e/mcp.spec.mjs` 9/9 qua đường MCP đầy đủ; 54 unit test |
| 06 side panel | ✅ xong | Pause 17 ms; 20 lần chuyển state không lệch |
| 07 safety | ✅ xong | 12/12 field nhạy cảm bị chặn; grant/forget; `docs/security-model.md` |
| 08 harden stable | ✅ xong | 43/43 gate trên **Chrome 159.0.8154.58**; `docs/stable-verification.md` |

### Chỗ plan nói khác thực tế (đã sửa theo số đo, không theo suy đoán)

1. **`--load-extension` không còn tác dụng** trên stable 159 — kể cả khi thêm
   `--disable-features=DisableLoadExtensionCommandLineSwitch`. Harness dùng CDP
   `Extensions.loadUnpacked`; người dùng thật load unpacked thủ công.
2. **Không có infobar** "being debugged" trên build này (phase 08 dự đoán là có).
3. **B3 không phải do `checkVisibility`** như giả thuyết đầu: nguyên nhân chính là
   **giới hạn depth 15** của walker (canva.com: 45 → 444 node khi nâng lên 40), và
   `checkVisibility` chỉ sai thêm. Đo được, ghi trong `docs/b3-diagnosis.md`.
4. **`cliclick` không gõ được phím** vì **layout bàn phím**, không phải quyền
   Accessibility như phase 04 ghi. `osascript` gửi được phím OS → dùng nó để đo.
5. **`keydown` / `wheel` không phân biệt được** agent với người bằng thuộc tính
   sự kiện — đã đo trên stable, xem `docs/stable-verification.md`. Lease giữ
   nguyên cách xử lý theo cửa sổ thời gian, nay là giới hạn đã biết.
6. **Group màu `blue`**, không phải `purple` như README §7.2 (phase-01 chốt blue).
7. **Bridge dùng long-poll, không SSE** — `EventSource` không có trong MV3 worker.

### Còn lại, nói rõ

- **Chưa đo tải/bộ nhớ** (T08.4): chưa chạy thủ tục 2000 element × 20 snapshot.
- **Chưa có native messaging host executable**: manifest sinh đúng nhưng nửa còn
  lại (`daemon/native-host.mjs`) chưa viết; test bơm secret trực tiếp.
- **Chưa chạy trên site thật như một gate**: canva/deepseek mới chỉ dùng để chẩn
  đoán, không phải test hồi quy.
