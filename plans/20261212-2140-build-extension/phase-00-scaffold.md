---
phase: 00
name: scaffold
title: Scaffold + verification harness
depends_on: []
blocks: [01, 02]
parallel_with: []
files_owned:
  - package.json
  - .gitignore
  - README.md (append only)
  - tests/**
  - scripts/**
  - extension/manifest.json
  - extension/src/.gitkeep
  - daemon/.gitkeep
gate: G-Trusted (harness smoke)
---

# Phase 00 — Scaffold + verification harness

## Mục tiêu

Dựng khung repo và **bộ test đo được** trước khi viết một dòng code sản phẩm nào. Mọi phase sau chỉ
được coi là xong khi gate của nó chạy xanh bằng `npm run` — không chấp nhận "đã thử thấy đúng".

Lý do làm trước: ba bug đã biết (B1 ring lệch 2 px, B2 hai chuột, B3 snapshot rỗng) đều là loại
**không nhìn ra bằng mắt**. Nếu harness có sau code thì sẽ không ai viết.

## Phạm vi

Có:
- Cấu trúc thư mục theo §11 của `README.md`.
- `package.json` với các script `test:*` tương ứng gate trong `plan.md` §5.
- Harness Playwright dùng chung: launch Chrome (For Testing + stable), load extension unpacked,
  đọc log service worker qua CDP.
- Một test smoke chứng minh harness chạy được.

Không có:
- Logic extension thật (phase 01+).
- Daemon (phase 05).
- CI/CD (phase 08).

## Task

### T00.1 — Khung thư mục

```sh
mkdir -p extension/src extension/media daemon/mcp shared tests/e2e tests/unit scripts
```

Kết quả mong đợi: `tree -L 2` khớp §11 trong `README.md`.

### T00.2 — `package.json`

```json
{
  "name": "chrome-agent-shell",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22" },
  "scripts": {
    "test": "node --test tests/unit/*.test.mjs",
    "test:e2e": "node --test tests/e2e/*.spec.mjs",
    "test:overlay-align": "node tests/e2e/overlay-align.spec.mjs",
    "test:click-through": "node tests/e2e/click-through.spec.mjs",
    "test:trusted": "node tests/e2e/trusted.spec.mjs",
    "test:cursor-lag": "node tests/e2e/cursor-lag.spec.mjs",
    "test:lease": "node tests/e2e/lease.spec.mjs",
    "test:stale-ref": "node tests/e2e/stale-ref.spec.mjs",
    "test:sensitive": "node tests/e2e/sensitive.spec.mjs",
    "test:shadow": "node tests/e2e/shadow.spec.mjs",
    "test:stable": "CODEWHALE_CHROME=stable node --test tests/e2e/*.spec.mjs"
  },
  "devDependencies": { "playwright": "^1.64.0" }
}
```

Không dependency runtime — daemon dùng Node thuần (giữ như quyết định của chromewhale).

### T00.3 — Harness dùng chung

`tests/e2e/_harness.mjs` xuất:

```js
export async function launchWithExtension({ headless = false, channel = 'testing' })
export async function readSwLog(page)            // chrome.storage.local.get('log')
export async function cdp(page)                  // newCDPSession
export async function dispatchDrag(cdp, points)  // press → move… → release, có sleep
export async function measureOverlay(page, target) // trả {ringCenter, cursorBox, delta}
```

`channel: 'testing'` dùng Chrome for Testing; `'stable'` dùng `/Applications/Google Chrome.app`
với `--user-data-dir` tạm (bắt buộc, vì stable 136+ bỏ qua remote debugging trên profile mặc định).

### T00.4 — Test smoke

`tests/e2e/smoke.spec.mjs`: mở trang trắng, attach debugger, dispatch 5 move, đọc log extension,
assert `attached === true` và `moves === 5`.

Đây là test duy nhất làm trong phase này; các `test:*` khác được viết ở phase tương ứng.
Script trỏ tới file chưa tồn tại là **được phép** ở phase này — chúng định nghĩa hợp đồng trước.

### T00.5 — `extension/manifest.json` tối thiểu

```json
{
  "manifest_version": 3,
  "name": "chrome-agent-shell",
  "version": "0.0.1",
  "permissions": ["debugger","tabs","tabGroups","sidePanel","scripting","activeTab","storage","nativeMessaging"],
  "host_permissions": ["<all_urls>"],
  "background": { "service_worker": "src/sw.js", "type": "module" },
  "side_panel": { "default_path": "src/panel.html" }
}
```

### T00.6 — Nối tài liệu cũ vào harness

Chuyển `docs/probe-cat-*` thành nguồn tham chiếu trong `tests/e2e/_harness.mjs` (copy logic, không
import từ `docs/`). Ghi một dòng trong `README.md` trỏ tới `plans/20261212-2140-build-extension/`.

## Verification

```sh
cd ~/Self-Works/chrome-agent-shell
npm install
npm run test:e2e -- smoke
```

Pass khi: exit 0, log có `attached`, `moves: 5`, không có `error`.

## Done criteria

- [ ] `tree -L 2` khớp `README.md` §11
- [ ] `npm run test:e2e -- smoke` xanh trên Chrome for Testing
- [ ] `npm run test:stable -- smoke` xanh trên Chrome stable (bắt buộc — đây là lần đầu phát hiện
      khác biệt giữa hai bản)
- [ ] `tests/e2e/_harness.mjs` export đủ 5 hàm ở T00.3
- [ ] Không có `node_modules` bị commit (`.gitignore` có nó)

## Rủi ro riêng của phase

| Rủi ro | Xử lý |
| --- | --- |
| Chrome stable 136+ bỏ qua `--remote-debugging-port` | `test:stable` phải dùng `--user-data-dir` tạm; nếu vẫn fail thì đọc log, không đoán |
| Playwright mặc định tải browser riêng | `executablePath` trỏ Chrome có sẵn, không phụ thuộc `npx playwright install` |
| Extension load unpacked cần `--load-extension` | Chrome stable bỏ flag này ở 137+; nếu fail, chuyển sang `chrome://extensions` thủ công và ghi rõ trong log |

## Bàn giao

Phase 01 và 02 bắt đầu được, chạy song song: 01 sửa `extension/src/sw.js`, 02 sửa
`extension/src/walker.js` — không trùng file.
