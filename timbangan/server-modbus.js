// Timbangan minyak (Modbus TCP) -> mencatat berat tertinggi per pemindahan -> total per shift -> pembagian ke daytank -> web.
// Tanpa dependensi, cukup Node.js.   Jalankan:  node server-modbus.js
// Pengaturan ada di file pengaturan.json (satu folder dengan file ini), jadi file ini tidak perlu disunting.

const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ---------- Pengaturan ----------
const DEFAULTS = {
  HOST: '192.168.43.180', PORT: 502, UNIT: 1, REG: 7, FN: 3, DIV: 100, SIGNED: false,
  UNIT_LABEL: 'kg', POLL_MS: 500, WEB_PORT: 3000,
  MIN_RECORD_KG: 300,   // berat yang dicatat minimal segini
  MIN_VALID_KG: 0,      // berat di bawah ini dianggap tidak valid
  MAX_VALID_KG: 600,    // berat di atas ini dianggap tidak valid (biasanya timbangan sedang minus)
  DROP_KG: 100,         // berat tertinggi dicatat begitu berat turun sebanyak ini dari puncaknya
  RISE_KG: 30,          // setelah mencatat: berat naik sebanyak ini dari titik terendah = pengisian baru
  SMOOTH_READS: 3,      // median beberapa pembacaan terakhir untuk menyaring gangguan sesaat
  CUTOFF: '07:00',      // pergantian hari produksi (sebaiknya sama dengan jam mulai Shift 1)
  TANKS: ['Daytank 1', 'Daytank 2'],  // daytank tujuan. Pembagian jumlahnya diisi operator per shift di halaman
  KAPASITAS_KG: 35000,  // kapasitas tiap daytank. Daytank yang sudah penuh tidak bisa diisi lagi
  STORAGE: ['Tangki 1', 'Tangki 2', 'Tangki 3', 'Tangki 4', 'Tangki 5'],  // tangki penyimpanan tujuan pemindahan dari daytank
  SHIFTS: [             // jam mulai tiap shift. Jam selesai = jam mulai shift berikutnya
    { nama: 'Shift 1', mulai: '07:00' },
    { nama: 'Shift 2', mulai: '15:00' },
    { nama: 'Shift 3', mulai: '23:00' },
  ],
  SAVE_RETRY_MS: 30000, // jika penyimpanan gagal, dicoba lagi otomatis tiap sekian ms
  PIN: '',              // kosong = tanpa PIN. Isi (angka/huruf) untuk melindungi penyimpanan pembagian daytank dan hapus catatan
};
const CFG_FILE = path.join(__dirname, 'pengaturan.json');
let userCfg = {};
try {
  userCfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
} catch (e) {
  if (e.code === 'ENOENT') {
    try { fs.writeFileSync(CFG_FILE, JSON.stringify(DEFAULTS, null, 2)); } catch (_) {}
    console.log('pengaturan.json belum ada, dibuat dengan nilai bawaan. Isi dengan pengaturan timbangan Anda lalu jalankan ulang.');
  } else {
    console.log('pengaturan.json tidak bisa dibaca:', e.message);
    process.exit(1);
  }
}
const { HOST, PORT, UNIT, REG, FN, DIV, SIGNED, UNIT_LABEL, POLL_MS, WEB_PORT,
  MIN_RECORD_KG, MIN_VALID_KG, MAX_VALID_KG, DROP_KG, RISE_KG, SMOOTH_READS, CUTOFF, TANKS: TANKS_CFG, SHIFTS: SHIFTS_CFG, KAPASITAS_KG, STORAGE: STORAGE_CFG, PIN, SAVE_RETRY_MS } = { ...DEFAULTS, ...userCfg };
const TANKS = (Array.isArray(TANKS_CFG) && TANKS_CFG.length ? TANKS_CFG : DEFAULTS.TANKS).map(String);
const CAP = Number(KAPASITAS_KG) > 0 ? Number(KAPASITAS_KG) : 35000;
const STORAGE = (Array.isArray(STORAGE_CFG) && STORAGE_CFG.length ? STORAGE_CFG : DEFAULTS.STORAGE).map(String);
const hm = (s) => {
  const p = String(s).split(':');
  const h = parseInt(p[0], 10), m = parseInt(p[1] || '0', 10);
  return Number.isFinite(h) && Number.isFinite(m) && h >= 0 && h < 24 && m >= 0 && m < 60 ? h * 60 + m : null;
};
const CUTOFF_MIN = hm(CUTOFF) === null ? 420 : hm(CUTOFF);
const LOG_FILE = path.join(__dirname, 'catatan-berat.json');
const REPORT_DIR = path.join(__dirname, 'laporan'); // satu file CSV per hari produksi

let latest = {
  raw: '', value: null, unit: UNIT_LABEL, valid: true, cand: null, armed: true,
  peak: null, min: MIN_RECORD_KG, lo: MIN_VALID_KG, hi: MAX_VALID_KG,
  ts: null, connected: false,
};
const clients = new Set();

// ---------- Penyimpanan catatan ----------
let store = { records: [] };
try {
  store = Object.assign(store, JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')));
} catch (e) {
  if (e.code !== 'ENOENT') {
    const bak = LOG_FILE + '.rusak-' + Date.now();
    try { fs.copyFileSync(LOG_FILE, bak); } catch (_) {}
    console.log('Peringatan: catatan lama tidak bisa dibaca, salinannya disimpan di', bak);
  }
}
if (!store.alokasi || typeof store.alokasi !== 'object') store.alokasi = {}; // pembagian daytank per hari produksi per shift
if (!Array.isArray(store.pindah)) store.pindah = [];             // pemindahan daytank -> tangki penyimpanan
if (!Array.isArray(store.pindahDihapus)) store.pindahDihapus = []; // arsip pemindahan yang dibatalkan
if (!store.awal || typeof store.awal !== 'object' || !store.awal.hari) store.awal = null; // isi awal daytank { hari, tank:{...} }

let saveInfo = { ok: true, at: null, err: null };
let dirty = false;
function save() {
  const data = JSON.stringify(store);
  const tmp = LOG_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, LOG_FILE);
  } catch (e1) {
    try { fs.writeFileSync(LOG_FILE, data); } // cadangan bila penggantian file ditolak (mis. dikunci antivirus atau sinkronisasi)
    catch (e2) {
      saveInfo = { ok: false, at: saveInfo.at, err: `${e2.code || ''} ${e2.message}`.trim() };
      dirty = true;
      console.log('GAGAL MENYIMPAN catatan:', saveInfo.err, '(data tetap ada di memori, dicoba lagi otomatis)');
      return false;
    }
  }
  saveInfo = { ok: true, at: Date.now(), err: null };
  dirty = false;
  return true;
}
setInterval(() => {
  if (!dirty) return;
  if (save()) {
    console.log('Catatan berhasil disimpan setelah percobaan ulang');
    for (const k of groupDays().keys()) writeDayFile(k);
    broadcastLog();
  }
}, SAVE_RETRY_MS);

const round2 = (n) => Math.round(n * 100) / 100;
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
const fmtId = (n) => n.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Hari produksi: waktu sebelum CUTOFF masuk ke tanggal sebelumnya (memakai jam PC server).
function prodDay(ts) {
  const d = new Date(ts);
  if (d.getHours() * 60 + d.getMinutes() < CUTOFF_MIN) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Shift: diurutkan mulai dari CUTOFF. Jam selesai sebuah shift = jam mulai shift berikutnya.
const SHIFTS = (() => {
  const src = Array.isArray(SHIFTS_CFG) ? SHIFTS_CFG : [];
  const seen = new Set();
  let list = src.map((s) => ({ nama: String((s && s.nama) || '').trim(), min: hm(s && s.mulai) }))
    .filter((s) => s.nama && s.min !== null && !seen.has(s.nama) && seen.add(s.nama));
  if (!list.length) list = DEFAULTS.SHIFTS.map((s) => ({ nama: s.nama, min: hm(s.mulai) }));
  list = list.map((s) => ({ ...s, off: (s.min - CUTOFF_MIN + 1440) % 1440 })).sort((a, b) => a.off - b.off);
  return list.map((s, i) => ({ nama: s.nama, off: s.off, mulai: hhmm(s.min), selesai: hhmm(list[(i + 1) % list.length].min) }));
})();

function shiftOf(ts) {
  const d = new Date(ts);
  const off = (d.getHours() * 60 + d.getMinutes() - CUTOFF_MIN + 1440) % 1440;
  let pick = SHIFTS[SHIFTS.length - 1];
  for (const s of SHIFTS) if (off >= s.off) pick = s;
  return pick.nama;
}

// Yang dicatat hanya waktu dan berat. Kolom lama (sisa, pindah, tujuan per catatan) diabaikan.
const norm = (r) => ({ no: r.no, ts: r.ts, berat: r.berat, unit: r.unit, hari: prodDay(r.ts), shift: shiftOf(r.ts) });

// Isi daytank dihitung berurutan per hari dan per shift: isi awal + pembagian shift (masuk) - pemindahan (keluar).
// Titik periksa tiap daytank adalah akhir tiap shift. Hari sebelum hari isi awal diatur tidak dihitung.
function stokSim(alokasi, pindah) {
  if (!store.awal) return null;
  const A = store.awal;
  const today = prodDay(Date.now());
  const pd = (pindah || []).map((p) => ({ ...p, hari: prodDay(p.ts), shift: shiftOf(p.ts) }));
  const set = new Set([A.hari, today]);
  Object.keys(alokasi || {}).forEach((h) => set.add(h));
  pd.forEach((p) => set.add(p.hari));
  const days = [...set].filter((h) => h >= A.hari).sort();
  const level = {};
  TANKS.forEach((k) => { level[k] = round2(Number(A.tank && A.tank[k]) || 0); });
  const out = { days: {}, lebih: [], minus: [], now: { ...level }, maks: {} };
  const titik = {};
  TANKS.forEach((k) => { titik[k] = []; });
  for (const hari of days) {
    const awal = { ...level }, masuk = {}, keluar = {};
    TANKS.forEach((k) => { masuk[k] = 0; keluar[k] = 0; });
    for (const s of SHIFTS) {
      const a = alokasi && alokasi[hari] && alokasi[hari][s.nama];
      for (const k of TANKS) {
        const m = a && a.tank ? round2(Number(a.tank[k]) || 0) : 0;
        const x = round2(pd.filter((p) => p.hari === hari && p.shift === s.nama && p.dari === k).reduce((t, p) => t + p.berat, 0));
        masuk[k] = round2(masuk[k] + m);
        keluar[k] = round2(keluar[k] + x);
        level[k] = round2(level[k] + m - x);
        titik[k].push({ hari, shift: s.nama, level: level[k], masuk: m });
        const info = { key: `${k}|${hari}|${s.nama}`, tank: k, hari, shift: s.nama, level: level[k] };
        if (level[k] > CAP + 0.005) out.lebih.push(info);
        if (level[k] < -0.005) out.minus.push(info);
      }
    }
    out.days[hari] = { awal, masuk, keluar, akhir: { ...level } };
    if (hari <= today) out.now = { ...level };
  }
  // Batas isian tiap shift: berapa kg maksimal yang masih muat tanpa melebihi kapasitas di shift itu maupun shift sesudahnya.
  for (const k of TANKS) {
    let suf = Infinity;
    for (let i = titik[k].length - 1; i >= 0; i--) {
      const t = titik[k][i];
      suf = Math.min(suf, CAP - t.level);
      out.maks[`${k}|${t.hari}|${t.shift}`] = Math.max(0, round2(t.masuk + suf));
    }
  }
  return out;
}

// Ringkasan satu hari produksi: total, total per shift, pembagian daytank per shift (diisi operator), isi daytank, dan pemindahan.
function dayView(o, sim) {
  const al = (store.alokasi && store.alokasi[o.hari]) || {};
  const shifts = SHIFTS.map((s) => {
    const x = o.sh[s.nama] || { count: 0, total: 0 };
    const total = round2(x.total);
    const a = al[s.nama];
    let alok = null, status = x.count > 0 ? 'belum' : 'kosong', selisih = 0;
    if (a && a.tank) {
      const tank = {};
      TANKS.forEach((k) => { tank[k] = round2(Number(a.tank[k]) || 0); });
      const sum = round2(TANKS.reduce((t, k) => t + tank[k], 0));
      alok = { tank, sum, at: a.at || null };
      selisih = round2(total - sum);
      status = Math.abs(selisih) < 0.005 ? 'sesuai' : 'selisih';
    }
    let maks = null;
    if (sim) {
      maks = {};
      TANKS.forEach((k) => { const v = sim.maks[`${k}|${o.hari}|${s.nama}`]; if (v !== undefined) maks[k] = v; });
    }
    return { nama: s.nama, mulai: s.mulai, selesai: s.selesai, count: x.count, total, alok, status, selisih, maks };
  });
  const tank = TANKS.map((nama) => ({ nama, total: round2(shifts.reduce((t, s) => t + (s.alok ? s.alok.tank[nama] : 0), 0)) }));
  const belum = round2(shifts.reduce((t, s) => t + (s.status === 'belum' ? s.total : s.status === 'selisih' ? s.selisih : 0), 0));
  const sd = sim && sim.days[o.hari];
  const stok = sd ? TANKS.map((nama) => ({ nama, awal: sd.awal[nama], masuk: sd.masuk[nama], keluar: sd.keluar[nama], akhir: sd.akhir[nama], penuh: sd.akhir[nama] >= CAP - 0.005 })) : null;
  const pindah = (store.pindah || []).map((p) => ({ ...p, hari: prodDay(p.ts), shift: shiftOf(p.ts) }))
    .filter((p) => p.hari === o.hari).sort((x, y) => x.ts - y.ts);
  return { hari: o.hari, count: o.count, total: round2(o.total), records: o.records, shifts, tank, belum, stok, pindah };
}

function groupDays(simIn) {
  const sim = simIn !== undefined ? simIn : stokSim(store.alokasi, store.pindah);
  const m = new Map();
  const base = (h) => { if (!m.has(h)) m.set(h, { hari: h, count: 0, total: 0, records: [], sh: {} }); return m.get(h); };
  store.records.map(norm).forEach((r) => {
    const o = base(r.hari);
    o.count++; o.total += r.berat; o.records.push(r);
    const x = o.sh[r.shift] || (o.sh[r.shift] = { count: 0, total: 0 });
    x.count++; x.total += r.berat;
  });
  (store.pindah || []).forEach((p) => base(prodDay(p.ts))); // hari yang hanya berisi pemindahan tetap ditampilkan
  for (const [k, o] of m) m.set(k, dayView(o, sim));
  return m;
}

function stokRingkas(sim) {
  if (!sim) return { diatur: false };
  const masalah = [
    ...sim.lebih.map((x) => `Isi tercatat ${x.tank} melebihi kapasitas (${fmtId(x.level)} ${UNIT_LABEL}) pada ${x.shift}, ${x.hari}. Periksa pembagian shift atau pemindahan.`),
    ...sim.minus.map((x) => `Isi tercatat ${x.tank} minus (${fmtId(x.level)} ${UNIT_LABEL}) pada ${x.shift}, ${x.hari}. Periksa pembagian shift atau pemindahan.`),
  ].slice(0, 5);
  return {
    diatur: true, hari: store.awal.hari, masalah,
    tank: TANKS.map((nama) => ({ nama, isi: sim.now[nama], sisa: round2(CAP - sim.now[nama]), penuh: sim.now[nama] >= CAP - 0.005 })),
  };
}

function logState() {
  const nowDay = prodDay(Date.now());
  const sim = stokSim(store.alokasi, store.pindah);
  const m = groupDays(sim);
  const fin = (o) => ({ ...o, records: o.records.slice().sort((x, y) => y.ts - x.ts), pindah: o.pindah.slice().sort((x, y) => y.ts - x.ts) });
  const hariIni = fin(m.get(nowDay) || dayView({ hari: nowDay, count: 0, total: 0, records: [], sh: {} }, sim));
  const sebelumnya = [...m.values()].filter((o) => o.hari !== nowDay)
    .sort((x, y) => (x.hari < y.hari ? 1 : -1)).slice(0, 31).map(fin);
  return {
    unit: UNIT_LABEL, cutoff: CUTOFF, tanks: TANKS, storage: STORAGE, kap: CAP,
    shiftList: SHIFTS.map((s) => ({ nama: s.nama, mulai: s.mulai, selesai: s.selesai })),
    pin: !!PIN, simpan: { file: LOG_FILE, ok: saveInfo.ok, at: saveInfo.at, err: saveInfo.err, total: store.records.length },
    stok: stokRingkas(sim), hariIni, sebelumnya,
  };
}

let lastDayShown = prodDay(Date.now());
setInterval(() => { // siarkan ulang saat pergantian hari produksi (cut off), walau tidak ada catatan baru
  const d = prodDay(Date.now());
  if (d !== lastDayShown) { lastDayShown = d; broadcastLog(); }
}, 15000);

function broadcastLog() {
  const msg = `event: log\ndata: ${JSON.stringify(logState())}\n\n`;
  for (const res of clients) res.write(msg);
}

// ---------- CSV dan laporan per hari ----------
function fmtTime(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
const num = (n) => String(n).replace('.', ',');
const HEADER = 'No;Hari produksi;Shift;Waktu;Berat;Satuan';
const line = (r) => [r.no, r.hari, r.shift, fmtTime(r.ts), num(r.berat), r.unit].join(';');
const sumRow = (label, hari, shift, val) => [label, hari, shift, '', num(round2(val)), UNIT_LABEL].join(';');
const csv = (rows) => '\uFEFF' + rows.join('\r\n');

function toCsvAll() {
  return csv([HEADER, ...store.records.map(norm).sort((a, b) => a.ts - b.ts).map(line)]);
}

function csvDay(hari) {
  const o = groupDays().get(hari);
  if (!o) return null;
  const recs = o.records.slice().sort((a, b) => a.ts - b.ts);
  const rows = [HEADER, ...recs.map(line)];
  o.shifts.forEach((s) => {
    rows.push(sumRow(`TOTAL ${s.nama}`, hari, s.nama, s.total));
    if (s.alok) TANKS.forEach((k) => rows.push(sumRow(`${s.nama} ke ${k}`, hari, s.nama, s.alok.tank[k])));
    if (s.status === 'belum') rows.push(sumRow(`${s.nama} belum dibagi ke daytank`, hari, s.nama, s.total));
    if (s.status === 'selisih') rows.push(sumRow(`${s.nama} selisih pembagian daytank`, hari, s.nama, s.selisih));
  });
  rows.push(sumRow('TOTAL', hari, '', o.total));
  o.tank.forEach((t) => rows.push(sumRow(`TOTAL ${t.nama}`, hari, '', t.total)));
  if (Math.abs(o.belum) >= 0.005) rows.push(sumRow('TOTAL belum dibagi ke daytank', hari, '', o.belum));
  if (o.stok) o.stok.forEach((t) => {
    rows.push(sumRow(`${t.nama} isi awal hari`, hari, '', t.awal));
    rows.push(sumRow(`${t.nama} masuk dari shift`, hari, '', t.masuk));
    rows.push(sumRow(`${t.nama} dipindah`, hari, '', t.keluar));
    rows.push(sumRow(`${t.nama} isi akhir hari`, hari, '', t.akhir));
  });
  o.pindah.forEach((p) => rows.push([`Pindah #${p.no} ${p.dari} ke ${p.ke}`, hari, p.shift, fmtTime(p.ts), num(p.berat), p.unit || UNIT_LABEL].join(';')));
  return csv(rows);
}

function toCsvHarian() {
  const days = [...groupDays().values()].sort((x, y) => (x.hari < y.hari ? -1 : 1));
  const head = ['Hari produksi', 'Jumlah catatan', 'Total berat', ...SHIFTS.map((s) => `Total ${s.nama}`), ...TANKS.map((k) => `Masuk ${k}`), 'Belum dibagi',
    ...TANKS.flatMap((k) => [`Awal ${k}`, `Dipindah ${k}`, `Akhir ${k}`]), 'Satuan'];
  const rows = [head.join(';')];
  days.forEach((o) => rows.push([o.hari, o.count, num(o.total),
    ...o.shifts.map((s) => num(s.total)), ...o.tank.map((t) => num(t.total)), num(o.belum),
    ...(o.stok ? o.stok.flatMap((t) => [num(t.awal), num(t.keluar), num(t.akhir)]) : TANKS.flatMap(() => ['', '', ''])), UNIT_LABEL].join(';')));
  return csv(rows);
}

function writeDayFile(hari) { // file laporan tiap hari produksi, diperbarui otomatis
  try {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const f = path.join(REPORT_DIR, `${hari}.csv`);
    const data = csvDay(hari);
    if (data) fs.writeFileSync(f, data); else fs.rmSync(f, { force: true });
  } catch (e) { console.log('Gagal menulis laporan harian:', e.message); }
}

// ---------- Mencatat ----------
function nextNo() {
  store.seq = Math.max(store.seq || 0, store.records.reduce((m, r) => Math.max(m, r.no), 0)) + 1;
  return store.seq; // nomor tidak dipakai ulang walau catatan terakhir dihapus
}

function addRecord(weight, ts) {
  const rec = { no: nextNo(), ts, berat: round2(weight), unit: UNIT_LABEL };
  store.records.push(rec);
  save();
  const hari = prodDay(ts);
  writeDayFile(hari);
  broadcastLog();
  console.log(`[${new Date(ts).toLocaleString('id-ID')}] #${rec.no} berat tercatat ${rec.berat} ${rec.unit} (${shiftOf(ts)}, hari produksi ${hari})`);
}

// Aturan pencatatan (tanpa menunggu berat stabil):
//  1. Hanya pembacaan valid (MIN_VALID_KG..MAX_VALID_KG) yang dipakai. Di luar itu diabaikan sepenuhnya.
//  2. Selama berat >= MIN_RECORD_KG, berat tertingginya diingat sebagai puncak.
//  3. Begitu berat turun DROP_KG dari puncak, puncak itu langsung dicatat (waktu = saat puncak tercapai).
//  4. Setelah mencatat, pencatatan berikutnya baru aktif setelah berat turun di bawah MIN_RECORD_KG
//     atau naik RISE_KG dari titik terendah (pengisian baru).
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
let raws = [];
let cand = null;       // berat tertinggi sejak pencatatan terakhir: { w, at }
let armed = true;
let trough = null;
let peakSeen = null;   // berat valid tertinggi sejak catatan terakhir (hanya untuk keterangan di halaman)

function checkWeight(raw, now) {
  raws.push(raw);
  if (raws.length > SMOOTH_READS) raws.shift();
  const v = median(raws); // menyaring lonjakan satu pembacaan

  if (!armed) {
    trough = trough === null ? v : Math.min(trough, v);
    if (v < MIN_RECORD_KG || v - trough >= RISE_KG) { armed = true; cand = null; peakSeen = null; }
  } else {
    if (peakSeen === null || v > peakSeen) peakSeen = v;
    if (v >= MIN_RECORD_KG && (!cand || v > cand.w)) cand = { w: v, at: now };
    if (cand && v <= cand.w - DROP_KG) {
      addRecord(cand.w, cand.at);
      armed = false; trough = v; cand = null; peakSeen = null;
    }
  }
  latest.cand = cand ? round2(cand.w) : null;
  latest.armed = armed;
  latest.peak = peakSeen === null ? null : round2(peakSeen);
}

// ---------- Timbangan via Modbus TCP ----------
function broadcast() {
  const msg = `data: ${JSON.stringify(latest)}\n\n`;
  for (const res of clients) res.write(msg);
}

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
    if (f[7] & 0x80) {
      latest.raw = 'Ditolak, kode error ' + f[8];
      latest.connected = true;
      broadcast();
      return;
    }
    const r = SIGNED ? f.readInt16BE(9) : f.readUInt16BE(9);
    const v = r / DIV;
    latest.raw = `reg${REG} = ${r}`;
    latest.value = v;
    latest.ts = Date.now();
    latest.connected = true;
    latest.valid = v >= MIN_VALID_KG && v <= MAX_VALID_KG;
    if (latest.valid) checkWeight(v, Date.now());
    else { raws = []; } // berat tidak valid: tidak dipakai sama sekali
    broadcast();
  }

  sock.on('connect', () => {
    console.log(`Terhubung ke ${HOST}:${PORT} (Modbus), membaca reg${REG}`);
    latest.connected = true;
    broadcast();
    poll();
    timer = setInterval(poll, POLL_MS);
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
    clearInterval(timer);
    clearTimeout(guard);
    latest.connected = false;
    raws = [];
    broadcast();
    console.log('Terputus, mencoba lagi dalam 3 detik...');
    setTimeout(connectScale, 3000);
  });
}

// ---------- Web ----------
const readBody = (req) => new Promise((ok, fail) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)); req.on('error', fail);
});
const safeDecode = (x) => { try { return decodeURIComponent(x); } catch (_) { return x; } };
const pinOk = (req) => !PIN || safeDecode(String(req.headers['x-pin'] || '')) === String(PIN);
const noPin = (res) => sendJson(res, 403, { error: 'PIN salah atau belum diisi' });
const sendJson = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const sendCsv = (res, name, data) => {
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` });
  res.end(data);
};

http.createServer(async (req, res) => {
  let m;
  try {
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(latest)}\n\n`);
      res.write(`event: log\ndata: ${JSON.stringify(logState())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
    } else if (req.url === '/api/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify(latest));
    } else if (req.url === '/api/log') {
      sendJson(res, 200, logState());
    } else if (req.url === '/api/alokasi' && req.method === 'POST') {
      // Menyimpan pembagian daytank untuk satu shift. Jumlah semua daytank harus sama dengan total shift.
      if (!pinOk(req)) return noPin(res);
      const b = JSON.parse((await readBody(req)) || '{}');
      const hari = String(b.hari || '');
      const day = groupDays().get(hari);
      if (!day) return sendJson(res, 404, { error: 'Tidak ada catatan pada hari produksi itu' });
      const sh = day.shifts.find((s) => s.nama === b.shift);
      if (!sh) return sendJson(res, 400, { error: 'Shift tidak dikenal' });
      const tank = {};
      let cents = 0;
      for (const k of TANKS) {
        const raw = b.tank && b.tank[k] !== undefined && b.tank[k] !== null && b.tank[k] !== '' ? b.tank[k] : 0;
        const v = Number(raw);
        if (!Number.isFinite(v) || v < 0) return sendJson(res, 400, { error: `Angka untuk ${k} tidak valid` });
        tank[k] = round2(v);
        cents += Math.round(tank[k] * 100);
      }
      if (cents !== Math.round(sh.total * 100)) {
        return sendJson(res, 400, { error: `Jumlah daytank ${fmtId(cents / 100)} ${UNIT_LABEL} tidak sama dengan total ${sh.nama} (${fmtId(sh.total)} ${UNIT_LABEL})` });
      }
      if (store.awal) { // daytank tidak boleh melebihi kapasitas
        const sebelum = stokSim(store.alokasi, store.pindah);
        const cand = JSON.parse(JSON.stringify(store.alokasi));
        (cand[hari] = cand[hari] || {})[sh.nama] = { tank, at: Date.now() };
        const sesudah = stokSim(cand, store.pindah);
        const lama = new Set(sebelum.lebih.map((x) => x.key));
        const baru = sesudah.lebih.find((x) => !lama.has(x.key));
        if (baru) return sendJson(res, 400, { error: `${baru.tank} akan menjadi ${fmtId(baru.level)} ${UNIT_LABEL}, melebihi kapasitas ${fmtId(CAP)} ${UNIT_LABEL} (pada ${baru.shift}, ${baru.hari}). Kurangi isian ${baru.tank} atau pindahkan dulu isinya ke tangki penyimpanan.` });
      }
      (store.alokasi[hari] = store.alokasi[hari] || {})[sh.nama] = { tank, at: Date.now() };
      save(); writeDayFile(hari); broadcastLog();
      console.log(`Pembagian ${sh.nama} (${hari}): ${TANKS.map((k) => `${k} ${tank[k]}`).join(', ')} ${UNIT_LABEL}`);
      sendJson(res, 200, { ok: true });
    } else if (req.url === '/api/awal' && req.method === 'POST') {
      // Isi tiap daytank pada awal hari produksi berjalan. Perhitungan isi dimulai dari sini.
      if (!pinOk(req)) return noPin(res);
      const b = JSON.parse((await readBody(req)) || '{}');
      const tank = {};
      for (const k of TANKS) {
        const raw = b.tank && b.tank[k] !== undefined && b.tank[k] !== null && b.tank[k] !== '' ? b.tank[k] : 0;
        const v = Number(raw);
        if (!Number.isFinite(v) || v < 0 || v > CAP) return sendJson(res, 400, { error: `Isi awal ${k} harus antara 0 dan ${fmtId(CAP)} ${UNIT_LABEL}` });
        tank[k] = round2(v);
      }
      store.awal = { hari: prodDay(Date.now()), tank, at: Date.now() };
      save();
      for (const k of groupDays().keys()) writeDayFile(k);
      broadcastLog();
      console.log(`Isi awal daytank (hari produksi ${store.awal.hari}): ${TANKS.map((k) => `${k} ${tank[k]}`).join(', ')} ${UNIT_LABEL}`);
      sendJson(res, 200, { ok: true });
    } else if (req.url === '/api/pindah' && req.method === 'POST') {
      // Mencatat pemindahan dari daytank ke tangki penyimpanan. Waktu = saat dicatat.
      if (!pinOk(req)) return noPin(res);
      if (!store.awal) return sendJson(res, 400, { error: 'Isi awal daytank belum diatur' });
      const b = JSON.parse((await readBody(req)) || '{}');
      const dari = String(b.dari || ''), ke = String(b.ke || '');
      if (!TANKS.includes(dari)) return sendJson(res, 400, { error: 'Daytank asal tidak dikenal' });
      if (!STORAGE.includes(ke)) return sendJson(res, 400, { error: 'Tangki tujuan tidak dikenal' });
      const v = Number(b.berat);
      if (!Number.isFinite(v) || v <= 0) return sendJson(res, 400, { error: 'Jumlah harus lebih dari 0' });
      if (v > CAP) return sendJson(res, 400, { error: `Jumlah melebihi kapasitas daytank (${fmtId(CAP)} ${UNIT_LABEL})` });
      const no = Math.max(store.seqPindah || 0, ...store.pindah.map((p) => p.no), ...store.pindahDihapus.map((p) => p.no), 0) + 1;
      store.seqPindah = no;
      const rec = { no, ts: Date.now(), dari, ke, berat: round2(v), unit: UNIT_LABEL };
      store.pindah.push(rec);
      save(); writeDayFile(prodDay(rec.ts)); broadcastLog();
      console.log(`Pemindahan #${no}: ${rec.berat} ${UNIT_LABEL} dari ${dari} ke ${ke} (${shiftOf(rec.ts)})`);
      const sim = stokSim(store.alokasi, store.pindah);
      const peringatan = sim && sim.now[dari] < -0.005
        ? `Perhatian: isi tercatat ${dari} jadi minus (${fmtId(sim.now[dari])} ${UNIT_LABEL}). Mungkin pembagian shift ke daytank ini belum disimpan.` : '';
      sendJson(res, 200, { ok: true, no, peringatan });
    } else if (req.url === '/api/pindah-hapus' && req.method === 'POST') {
      if (!pinOk(req)) return noPin(res);
      const b = JSON.parse((await readBody(req)) || '{}');
      const i = store.pindah.findIndex((p) => p.no === Number(b.no));
      if (i < 0) return sendJson(res, 404, { error: 'Pemindahan tidak ditemukan' });
      const hari = prodDay(store.pindah[i].ts);
      const [gone] = store.pindah.splice(i, 1);
      store.pindahDihapus.push({ ...gone, dihapus: Date.now() }); // arsip, bisa dipulihkan manual
      save(); writeDayFile(hari); broadcastLog();
      console.log(`Pemindahan #${gone.no} dibatalkan`);
      sendJson(res, 200, { ok: true });
    } else if (req.url === '/api/delete' && req.method === 'POST') {
      if (!pinOk(req)) return noPin(res);
      const b = JSON.parse((await readBody(req)) || '{}');
      const i = store.records.findIndex((r) => r.no === Number(b.no));
      if (i < 0) return sendJson(res, 404, { error: 'Catatan tidak ditemukan' });
      const hari = prodDay(store.records[i].ts);
      const [gone] = store.records.splice(i, 1);
      (store.deleted = store.deleted || []).push({ ...gone, dihapus: Date.now() }); // arsip, bisa dipulihkan manual
      save(); writeDayFile(hari); broadcastLog();
      console.log(`Catatan #${gone.no} dihapus`);
      sendJson(res, 200, { ok: true });
    } else if ((m = req.url.match(/^\/api\/hari\/(\d{4}-\d{2}-\d{2})\.csv$/))) {
      const data = csvDay(m[1]);
      if (!data) return sendJson(res, 404, { error: 'Tidak ada catatan pada hari produksi itu' });
      sendCsv(res, `catatan-${m[1]}.csv`, data);
    } else if (req.url === '/api/export-harian.csv') {
      sendCsv(res, `rekap-harian-${new Date().toISOString().slice(0, 10)}.csv`, toCsvHarian());
    } else if (req.url === '/api/export.csv') {
      sendCsv(res, `semua-catatan-${new Date().toISOString().slice(0, 10)}.csv`, toCsvAll());
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    }
  } catch (e) {
    console.log('Error:', e.message);
    if (!res.headersSent) sendJson(res, 500, { error: e.message });
  }
}).listen(WEB_PORT, () => {
  console.log(`Buka http://localhost:${WEB_PORT}`);
  console.log(`Timbangan ${HOST}:${PORT} unit ${UNIT} fungsi ${FN} register ${REG} pembagi ${DIV}, dibaca tiap ${POLL_MS} ms`);
  console.log(`Berat valid ${MIN_VALID_KG}-${MAX_VALID_KG} ${UNIT_LABEL}. Dicatat: berat tertinggi (minimal ${MIN_RECORD_KG} ${UNIT_LABEL}) langsung saat berat turun ${DROP_KG} ${UNIT_LABEL} dari puncaknya. Hari produksi berganti pukul ${CUTOFF}, sekarang: ${prodDay(Date.now())}`);
  console.log(`Shift: ${SHIFTS.map((s) => `${s.nama} ${s.mulai}-${s.selesai}`).join(', ')} (sekarang: ${shiftOf(Date.now())})`);
  console.log(`Data disimpan di: ${LOG_FILE} (${store.records.length} catatan dimuat)`);
  console.log(`Kapasitas tiap daytank ${CAP} ${UNIT_LABEL}. Tangki penyimpanan: ${STORAGE.join(', ')}. Isi awal daytank: ${store.awal ? `diatur untuk hari produksi ${store.awal.hari}` : 'BELUM diatur (isi lewat halaman)'}`);
  console.log(`Daytank: ${TANKS.join(' / ')}, jumlahnya diisi operator per shift di halaman. PIN: ${PIN ? 'aktif' : 'tidak dipakai'}`);
  for (const k of groupDays().keys()) writeDayFile(k); // pastikan laporan tiap hari ada, termasuk dari catatan lama
  connectScale();
});
