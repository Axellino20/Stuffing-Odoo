// Dijalankan SATU KALI untuk memperbaiki catatan lama yang tersimpan saat DIV masih 1
// (angkanya 100 kali terlalu besar). Membagi berat, sisa, dan pindah dengan 100.
//
// Cara pakai (HENTIKAN server dulu, supaya data tidak tertimpa):
//    node perbaiki-skala.js
// Faktor lain (jarang diperlukan):  node perbaiki-skala.js 10
//
// Salinan cadangan dibuat otomatis, dan skrip menolak berjalan dua kali.

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'catatan-berat.json');
const FAKTOR = Number(process.argv[2] || 100);
if (!(FAKTOR > 0)) { console.log('Faktor tidak valid.'); process.exit(1); }

let store;
try {
  store = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (e) {
  console.log('Tidak bisa membaca catatan-berat.json:', e.message);
  process.exit(1);
}
if (store.skalaDiperbaiki) {
  console.log(`Catatan sudah pernah diperbaiki (faktor ${store.skalaDiperbaiki}). Tidak ada yang diubah.`);
  process.exit(0);
}

const cadangan = `${FILE}.sebelum-perbaikan-${Date.now()}`;
fs.copyFileSync(FILE, cadangan);

const bagi = (n) => Math.round((n / FAKTOR) * 100) / 100;
const perbaiki = (r) => { for (const k of ['berat', 'sisa', 'pindah']) if (typeof r[k] === 'number') r[k] = bagi(r[k]); };
const records = store.records || [];
records.forEach(perbaiki);
(store.deleted || []).forEach(perbaiki);
store.skalaDiperbaiki = FAKTOR;
fs.writeFileSync(FILE, JSON.stringify(store));

console.log(`Selesai: ${records.length} catatan dibagi ${FAKTOR}.`);
console.log('Cadangan data lama:', cadangan);
if (records.length) {
  const r = records[records.length - 1];
  console.log(`Contoh catatan terakhir sekarang: berat ${r.berat}, sisa ${r.sisa != null ? r.sisa : '-'}, pindah ${r.pindah != null ? r.pindah : r.berat}`);
}
