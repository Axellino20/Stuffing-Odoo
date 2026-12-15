// Penghubung timbangan (TCP) -> web. Tanpa dependensi, cukup Node.js.
// Jalankan:  node server.js
// Uji tanpa timbangan:  set SIM=1  lalu  node server.js

const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ====== UBAH DI SINI ======
const SCALE_HOST = '192.168.43.180'; // IP timbangan
const SCALE_PORT = 502;             // GANTI dengan port data yang benar
const WEB_PORT = 3000;               // port halaman web
// ==========================

const CFG = {
  host: process.env.SCALE_HOST || SCALE_HOST,
  port: parseInt(process.env.SCALE_PORT || SCALE_PORT, 10),
  web: parseInt(process.env.WEB_PORT || WEB_PORT, 10),
  sim: process.env.SIM === '1',
};

let latest = { raw: '', value: null, unit: 'kg', stable: null, ts: null, connected: false };
const clients = new Set();

function broadcast() {
  const msg = `data: ${JSON.stringify(latest)}\n\n`;
  for (const res of clients) res.write(msg);
}

// Ambil angka dari satu baris data. Sesuaikan di sini jika format Wintek berbeda.
function parseLine(line) {
  const clean = line.replace(/[^\x20-\x7E]/g, ' ').trim();
  if (!clean) return;
  const num = clean.match(/[-+]?\d+(?:[.,]\d+)?/);
  if (!num) return;
  latest.raw = clean;
  latest.value = parseFloat(num[0].replace(',', '.'));
  const unit = clean.match(/\b(kg|g|lb|t)\b/i);
  if (unit) latest.unit = unit[1].toLowerCase();
  if (/\b(US|UN|MOTION)\b/i.test(clean)) latest.stable = false;
  else if (/\b(ST|STABLE)\b/i.test(clean)) latest.stable = true;
  latest.ts = Date.now();
  broadcast();
}

function connectScale() {
  if (CFG.sim) {
    latest.connected = true;
    let w = 0;
    setInterval(() => {
      w = Math.max(0, w + (Math.random() - 0.35) * 8);
      parseLine(`ST,GS,${w.toFixed(1).padStart(8, ' ')} kg`);
    }, 700);
    return;
  }
  let buf = '';
  const sock = net.connect(CFG.port, CFG.host);
  sock.setKeepAlive(true, 10000);
  sock.on('connect', () => {
    console.log(`Terhubung ke timbangan ${CFG.host}:${CFG.port}`);
    latest.connected = true;
    broadcast();
  });
  sock.on('data', (chunk) => {
    buf += chunk.toString('latin1');
    const lines = buf.split(/[\r\n]+/);
    buf = lines.pop(); // sisa baris yang belum lengkap
    lines.forEach(parseLine);
    if (buf.length > 200) { parseLine(buf); buf = ''; } // data tanpa terminator
  });
  sock.on('error', (e) => console.log('Error timbangan:', e.message));
  sock.on('close', () => {
    latest.connected = false;
    broadcast();
    console.log('Terputus, mencoba lagi dalam 3 detik...');
    setTimeout(connectScale, 3000);
  });
}

http.createServer((req, res) => {
  if (req.url === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify(latest)}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
  } else if (req.url === '/api/latest') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(latest));
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }
}).listen(CFG.web, () => {
  console.log(`Buka http://localhost:${CFG.web}`);
  connectScale();
});
