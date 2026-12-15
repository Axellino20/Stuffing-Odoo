const net = require('net');
const HOST = '192.168.43.180', PORT = 502, UNIT = 1, FN = 3; // ganti PORT jika perlu
const START = parseInt(process.argv[2] || '0'), COUNT = parseInt(process.argv[3] || '20');
let prev = null, id = 0;
const s = net.connect(PORT, HOST);
function poll() {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(++id & 0xffff, 0); b.writeUInt16BE(0, 2); b.writeUInt16BE(6, 4);
  b.writeUInt8(UNIT, 6); b.writeUInt8(FN, 7);
  b.writeUInt16BE(START, 8); b.writeUInt16BE(COUNT, 10);
  s.write(b);
}
s.on('connect', () => { console.log('terhubung, taruh/angkat beban...'); poll(); setInterval(poll, 500); });
s.on('data', (d) => {
  if (d[7] & 0x80) { console.log('Ditolak, kode', d[8]); return; }
  const n = d[8] / 2, regs = [];
  for (let i = 0; i < n; i++) regs.push(d.readUInt16BE(9 + i * 2));
  if (prev) {
    const ch = [];
    regs.forEach((v, i) => { if (v !== prev[i]) ch.push(`reg${START + i}: ${prev[i]} -> ${v}`); });
    if (ch.length) console.log(ch.join(' | '));
  } else console.log('awal:', regs.join(', '));
  prev = regs;
});
s.on('error', (e) => console.log('gagal', e.message));