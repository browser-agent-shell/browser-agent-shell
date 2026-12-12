import http from 'node:http';
import fs from 'node:fs';
const html = fs.readFileSync('/tmp/cdptest/canvas.html');
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(html);
}).listen(7788, '127.0.0.1', () => console.log('serving on 7788'));
