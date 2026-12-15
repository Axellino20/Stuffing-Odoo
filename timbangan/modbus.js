const net = require('net');
const HOST = '192.168.43.180', PORT = 502, UNIT = 1; // ganti PORT jika perlu
const START = parseInt(process.argv[2] || '0'), COUNT = parseInt(process.argv[3] || '10');
const s = net.connect(PORT, HOST);
function req(fn, id) {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(id, 0); b.writeUInt16BE(0, 2); b.writeUInt16BE(6, 4);
  b.writeUInt8(UNIT, 6); b.writeUInt8(fn, 7);
  b.writeUInt16BE(START, 8); b.writeUInt16BE(COUNT, 10);
  s.write(b);
}
s.on('connect', () => { console.log('terhubung'); req(3, 1); setTimeout(() => req(4, 2), 1000); });
s.on('data', (d) => {
  if (d[7] & 0x80) { console.log('Ditolak, kode error', d[8]); return; }
  const n = d[8], regs = [];
  for (let i = 0; i < n / 2; i++) regs.push(d.readUInt16BE(9 + i * 2));
  console.log('Fungsi', d[7], 'register:', regs.join(', '));
  if (n >= 4) console.log('  gabungan reg0-1 sebagai int32:', d.readInt32BE(9), ' float:', d.readFloatBE(9));
});
s.on('error', (e) => console.log('gagal', e.message));
setTimeout(() => process.exit(), 5000);