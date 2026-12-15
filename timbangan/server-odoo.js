// Timbangan (Modbus TCP) -> halaman web -> Odoo 17/18 (Manufacturing Order).
// Tanpa dependensi, cukup Node.js 18+.   Jalankan:  node server-odoo.js

const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ====== TIMBANGAN (samakan dengan server-modbus.js yang sudah berhasil) ======
const HOST = '192.168.43.180';
const PORT = 502;
const UNIT = 1;
const REG = 7;          // GANTI: nomor register berat
const FN = 3;
const DIV = 1;
const SIGNED = false;
const UNIT_LABEL = 'kg';
const POLL_MS = 500;
const WEB_PORT = 3000;

// ====== ODOO ======
const ODOO_URL = 'http://192.168.43.145:8069';   // alamat Odoo (tanpa garis miring di akhir)
const ODOO_DB = 'proyek';            // GANTI: nama database Odoo
const ODOO_USER = 'admin';                  // GANTI: login (email/username) pengguna Odoo
const ODOO_KEY = '3a70482f46dda356bbad1d73e42642f30256dff2';            // GANTI: API key (lihat panduan)
const TARGET_FIELD = 'qty_producing';       // kolom MO yang diisi dengan berat
// ==========================

let latest = { raw: '', value: null, unit: UNIT_LABEL, stable: null, ts: null, connected: false };
const clients = new Set();

function broadcast() {
  const msg = `data: ${JSON.stringify(latest)}\n\n`;
  for (const res of clients) res.write(msg);
}

// ---------- Timbangan via Modbus TCP ----------
function connectScale() {
  let buf = Buffer.alloc(0), id = 0, waiting = false, timer = null, guard = null;
  const sock = net.connect(PORT, HOST);
  sock.setKeepAlive(true, 10000);

  function poll() {
    if (waiting) return;
    waiting = true;
    const b = Buffer.alloc(12);
    b.writeUInt16BE(++id & 0xffff, 0);
    b.writeUInt16BE(0, 2);
    b.writeUInt16BE(6, 4);
    b.writeUInt8(UNIT, 6);
    b.writeUInt8(FN, 7);
    b.writeUInt16BE(REG, 8);
    b.writeUInt16BE(1, 10);
    sock.write(b);
    guard = setTimeout(() => { console.log('Tidak ada jawaban, sambungan diulang'); sock.destroy(); }, 3000);
  }

  function handle(f) {
    waiting = false;
    clearTimeout(guard);
    if (f[7] & 0x80) { latest.raw = 'Ditolak, kode error ' + f[8]; broadcast(); return; }
    const r = SIGNED ? f.readInt16BE(9) : f.readUInt16BE(9);
    latest.raw = `reg${REG} = ${r}`;
    latest.value = r / DIV;
    latest.ts = Date.now();
    latest.connected = true;
    broadcast();
  }

  sock.on('connect', () => {
    console.log(`Timbangan terhubung ${HOST}:${PORT}, membaca reg${REG}`);
    latest.connected = true; broadcast();
    poll(); timer = setInterval(poll, POLL_MS);
  });
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 7) {
      const len = buf.readUInt16BE(4);
      if (buf.length < 6 + len) break;
      const frame = buf.slice(0, 6 + len);
      buf = buf.slice(6 + len);
      handle(frame);
    }
  });
  sock.on('error', (e) => console.log('Error timbangan:', e.message));
  sock.on('close', () => {
    clearInterval(timer); clearTimeout(guard);
    latest.connected = false; broadcast();
    console.log('Timbangan terputus, mencoba lagi dalam 3 detik...');
    setTimeout(connectScale, 3000);
  });
}

// ---------- Odoo (JSON-RPC, Odoo 17/18) ----------
let uid = null;

async function rpc(service, method, args) {
  const r = await fetch(ODOO_URL + '/jsonrpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args }, id: Date.now() }),
  });
  const j = await r.json();
  if (j.error) throw new Error((j.error.data && j.error.data.message) || j.error.message);
  return j.result;
}

async function odoo(model, method, args, kwargs) {
  try {
    if (!uid) {
      uid = await rpc('common', 'authenticate', [ODOO_DB, ODOO_USER, ODOO_KEY, {}]);
      if (!uid) throw new Error('Login Odoo gagal: periksa ODOO_DB, ODOO_USER, dan ODOO_KEY');
    }
    return await rpc('object', 'execute_kw', [ODOO_DB, uid, ODOO_KEY, model, method, args, kwargs || {}]);
  } catch (e) {
    uid = null; // login ulang pada permintaan berikutnya
    throw e;
  }
}

// ---------- Web ----------
const readBody = (req) => new Promise((ok, fail) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)); req.on('error', fail);
});
const sendJson = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  try {
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(latest)}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
    } else if (req.url === '/api/latest') {
      sendJson(res, 200, latest);
    } else if (req.url === '/api/mo') {
      const rows = await odoo('mrp.production', 'search_read',
        [[['state', 'in', ['confirmed', 'progress', 'to_close']]]],
        { fields: ['name', 'product_id', 'product_qty', 'state'], limit: 50, order: 'id desc' });
      sendJson(res, 200, rows);
    } else if (req.url === '/api/send' && req.method === 'POST') {
      const { id } = JSON.parse((await readBody(req)) || '{}');
      if (!id) return sendJson(res, 400, { error: 'Manufacturing Order belum dipilih' });
      if (!latest.connected || latest.value === null) return sendJson(res, 409, { error: 'Timbangan belum terhubung atau belum ada angka' });
      const qty = Math.round(latest.value * 1000) / 1000;
      await odoo('mrp.production', 'write', [[Number(id)], { [TARGET_FIELD]: qty }]);
      const [mo] = await odoo('mrp.production', 'read', [[Number(id)]], { fields: ['name', TARGET_FIELD] });
      console.log(`Terkirim ${qty} ke ${mo.name}`);
      sendJson(res, 200, { ok: true, qty, name: mo.name });
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(__dirname, 'index-odoo.html')));
    }
  } catch (e) {
    console.log('Error:', e.message);
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
  }
}).listen(WEB_PORT, () => {
  console.log(`Buka http://localhost:${WEB_PORT}`);
  connectScale();
});
