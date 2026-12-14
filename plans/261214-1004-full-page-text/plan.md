---
plan: full-page-text
slug: 261214-1004-full-page-text
status: implemented
created: 2026-12-14
project: browser-agent-shell
mode: auto
phases: 1
authority: plan.md là mục lục; phase file là thẩm quyền thi hành
---

# Plan: `page_get_text` đọc được trọn nội dung trang

## 1. Vì sao

`page_get_text` hiện trả về chữ sai và thiếu. Đã chạy thử hàm `pageText` của
`extension/src/find.js` trên Chrome for Testing (script: `probe-clone-text.mjs`):

| Nội dung trên trang | `page_get_text` hiện tại | `innerText` của phần tử thật |
| --- | --- | --- |
| Chữ `display:none`, `hidden`, `visibility:hidden` | **có** (lọt ra) | không |
| `line A<br>line B` | `line Aline B` | `line A\nline B` |
| `<li>item 1</li><li>item 2</li>` | `item 1item 2` | `item 1\nitem 2` |
| `<h1>Title</h1><p>Para…` | `TitlePara…` | `Title\n\nPara…` |
| Chữ trong open shadow root | không | không |
| Chữ trong iframe cùng origin | không | không |
| nav / aside / footer | không (do chọn vùng) | — |
| Giá trị `input` | không (đúng) | không |

Nguyên nhân: hàm gọi `innerText` trên **bản sao đã tách khỏi trang**. Phần tử không được render
thì `innerText` trả y như `textContent`, nên mất bố cục và không lọc được chữ bị ẩn. `cloneNode`
cũng không sao chép shadow root, và iframe bị xoá khỏi bản sao.

Không sửa được bằng cách chuyển sang `innerText` trên phần tử thật. Lần thử thứ hai
(`probe-live-innertext.mjs`) cho thấy cách đó **lộ dữ liệu người dùng**: chữ gõ trong
`contenteditable` và toàn bộ option của `select` đều có trong kết quả. Nó cũng vẫn không vào
shadow root hay iframe. Cách sửa vì vậy là tự viết một hàm duyệt DOM thật.

Ngoài ra còn hai giới hạn: tối đa 200.000 ký tự và không có `offset`, nên phần sau chỗ cắt mất
luôn; và agent không thể chủ động đọc cả trang khi cần nav hoặc footer.

## 2. Kết quả mong muốn

- Chữ trả về khớp với những gì người dùng nhìn thấy: không có chữ bị ẩn, có xuống dòng theo khối.
- Đọc được open shadow root và iframe cùng origin. Những gì không đọc được (closed shadow root,
  iframe khác origin) được **đếm và báo**, không im lặng bỏ qua.
- Agent đọc tiếp được từng đoạn bằng `offset`, cho tới hết trang.
- Agent chọn được đọc vùng nội dung chính (mặc định, như hiện nay) hoặc cả trang.
- Vẫn không bao giờ đọc giá trị trường nhập: `input`, `textarea`, `select`, `contenteditable`.

## 3. Ngoài phạm vi

- Crawl nhiều trang hoặc tự cuộn để tải nội dung lazy-load. Tool chỉ đọc DOM hiện có; agent tự
  cuộn bằng `page_scroll` nếu cần.
- Đọc iframe khác origin. Việc đó cần inject theo `frameId` và cấp quyền riêng; để plan khác.
- Xuất Markdown (heading `#`, link `[text](url)`). Chỉ trả plain text như hợp đồng hiện tại.

## 4. Phase

| Phase | Nội dung | Gate |
| --- | --- | --- |
| [01](phase-01-page-text-walker.md) | Hàm duyệt DOM mới, `offset`, `scope`, báo phần không đọc được | `test:read-tools`, `test:truthful`, `npm test` |

## 5. Tiêu chí nghiệm thu

1. Fixture của `probe-clone-text.mjs` (đưa vào e2e) cho kết quả: không có ba marker bị ẩn; có
   `line A\nline B` và `item 1\nitem 2`; có `SHADOW-MARKER` và `IFRAME-MARKER`; không có
   `secret@x.com`.
2. `contenteditable`, giá trị `textarea` người dùng vừa gõ, và option của `select` không xuất hiện.
   Mỗi trường được thay bằng `[label]`.
3. Trang dài hơn `maxChars`: gọi lặp với `offset = nextOffset` ghép lại đúng bằng toàn văn,
   lần cuối có `truncated: false` và `nextOffset: null`.
4. `scope: "body"` trả về cả `NAV-MARKER`, `ASIDE-MARKER`, `FOOTER-MARKER`; mặc định thì không.
5. Kết quả có `skipped.crossOriginFrames` đúng với fixture. Closed shadow root đọc được qua
   `chrome.dom.openOrClosedShadowRoot` (giống `walker.js`), nên được đọc và đếm trong
   `shadowRoots.closed` thay vì bị báo là bỏ qua.
6. `G-ReadText`, `G-Truthful 3` và các gate hiện có vẫn xanh. Kết quả vẫn được bọc trong
   envelope untrusted.

## 6. Quyết định (2026-12-14)

- `scope` mặc định giữ là `"main"`.
- Option của `select`, kể cả option đang chọn, coi là giá trị trường và không đọc.
- Theo spec của `innerText`, chỉ `<p>` có hai dấu xuống dòng; heading có một. Kết quả khớp với
  `innerText` của phần tử thật trên fixture.
