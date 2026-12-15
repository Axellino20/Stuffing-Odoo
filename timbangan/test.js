const net = require('net');
const HOST = '192.168.43.180';
const PORT = 21;

const s = net.connect(PORT, HOST);
s.on('connect', () => console.log('OK, port terbuka'));
s.on('data', (d) => console.log('Data masuk:', JSON.stringify(d.toString())));
s.on('error', (e) => { console.log('GAGAL:', e.message); process.exit(); });
setTimeout(() => { console.log('Selesai tes'); process.exit(); }, 8000);