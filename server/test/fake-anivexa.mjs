import http from 'node:http';
const ignoreTerm = process.env.FAKE_IGNORE_TERM === '1';
if (ignoreTerm) process.on('SIGTERM', () => {});
http.createServer((req, res) => {
  if (req.url === '/hang') { const end = Date.now() + 60000; while (Date.now() < end); }
  if (req.url === '/secrets') return res.end(JSON.stringify({ gemini: process.env.GEMINI_API_KEY || null }));
  if (req.url === '/crash') process.exit(2);
  res.statusCode = req.url.startsWith('/episodes') ? 500 : 200;
  res.end('{}');
}).listen(Number(process.env.PORT));
