const net = require('net');
const HOST = '192.168.43.180';
const MAX = 10000, PAR = 300;
const found = [];
let pending = 0, next = 1;

function probe(port, done) {
  const s = net.connect({ host: HOST, port, timeout: 1500 });
  s.on('connect', () => { found.push(port); console.log('TERBUKA:', port); s.destroy(); });
  s.on('timeout', () => s.destroy());
  s.on('error', () => {});
  s.on('close', done);
}

function run() {
  while (pending < PAR && next <= MAX) {
    pending++;
    probe(next++, () => { pending--; run(); });
  }
  if (pending === 0 && next > MAX) {
    console.log('Selesai. Port terbuka:', found.join(', ') || 'tidak ada');
  }
}
run();