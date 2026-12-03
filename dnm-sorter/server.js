// Minimal local server for DNM + Permission Lost sorter (portable AM handoff only).
// When this folder sits inside the Quality package, use the parent server instead:
//   cd .. && node server.js   (serves /dnm on the same port as the dashboard)
// Run standalone: node server.js
// Open: http://127.0.0.1:4800/

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.DNM_PORT || process.env.QUALITY_PORT || '4800', 10);
const ROOT = __dirname;
const HTML = path.join(ROOT, 'dnm-sorter.html');

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && (url === '/' || url === '/dnm' || url === '/dnm-sorter.html')) {
    if (!fs.existsSync(HTML)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('dnm-sorter.html not found in this folder.');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(HTML));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`DNM + Permission Lost sorter — by Jonathan Roa`);
  console.log(`  http://127.0.0.1:${PORT}/`);
  console.log(`\nLeave this window open while using the tool.`);
});
