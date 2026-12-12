import http from 'node:http';
const html = `<!doctype html><html lang="en"><head><style>
  body{margin:0;font:16px system-ui;background:#f6f6f4;color:#111}
  .wrap{padding:60px 40px}
  h1{font-size:22px;margin:0 0 8px}
  p{color:#555;margin:0 0 28px}
  button{font:600 15px system-ui;padding:14px 26px;border-radius:10px;border:1px solid #ccc;background:#fff;cursor:pointer}
  button:active{background:#e8f7ef}
  #onclick{color:#0a7a52;font-weight:600}
  .card{margin-top:26px;padding:18px;border:1px solid #e2e2dd;border-radius:12px;background:#fff;max-width:420px}
</style></head><body><div class="wrap">
  <h1>Overlay cursor probe</h1>
  <p>This page has no overlay of its own. The content script injects it.</p>
  <button id="b">Click me</button>
  <p>Clicks received: <span id="onclick">0</span></p>
  <div class="card">Checks: (1) the overlay does not block clicks, (2) the page cannot read the shadow root, (3) the agent cursor lands on the real click point.</div>
</div>
<script>
  window.__clicks = 0;
  document.getElementById('b').addEventListener('click', () => {
    window.__clicks++;
    document.getElementById('onclick').textContent = window.__clicks;
  });
</script></body></html>`;
http.createServer((q, s) => { s.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); s.end(html); }).listen(7799, '127.0.0.1', () => console.log('up'));
