const net = require('net');
const HOST = '192.168.43.180';
const ports = process.argv.slice(2).map(Number);
if (!ports.length) { console.log('Contoh: node listen.js 23 8899'); process.exit(); }

ports.forEach((port) => {
  const s = net.connect({ host: HOST, port });
  s.on('connect', () => console.log(`[${port}] terhubung`));
  s.on('data', (d) => console.log(`[${port}] DATA:`, JSON.stringify(d.toString())));
  s.on('error', (e) => console.log(`[${port}] gagal:`, e.message));
});
setTimeout(() => { console.log('Selesai'); process.exit(); }, 15000);