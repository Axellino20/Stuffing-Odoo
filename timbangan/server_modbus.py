# Server timbangan via Modbus TCP -> web (Python, tanpa library tambahan).
# Jalankan:  python server_modbus.py

import json
import os
import socket
import struct
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# ====== UBAH DI SINI ======
HOST = "192.168.43.180"  # IP timbangan
PORT = 502               # port Modbus
UNIT = 1                 # Unit ID
REG = 7                  # GANTI: nomor register berat (sama seperti di versi Node.js)
FN = 3                   # 3 = Holding Register
DIV = 1                  # pembagi: 10 -> 1 desimal, 100 -> 2 desimal
SIGNED = False           # True jika berat bisa negatif
UNIT_LABEL = "kg"
POLL_S = 0.5             # seberapa sering membaca (detik)
WEB_PORT = 3000
# ==========================

BASE = os.path.dirname(os.path.abspath(__file__))
latest = {"raw": "", "value": None, "unit": UNIT_LABEL, "stable": None, "ts": None, "connected": False}
cond = threading.Condition()
version = 0


def update(**kw):
    global version
    with cond:
        latest.update(kw)
        version += 1
        cond.notify_all()


def recv_exact(sock, n):
    data = b""
    while len(data) < n:
        chunk = sock.recv(n - len(data))
        if not chunk:
            raise ConnectionError("koneksi ditutup oleh timbangan")
        data += chunk
    return data


def scale_loop():
    tid = 0
    while True:
        try:
            with socket.create_connection((HOST, PORT), timeout=3) as s:
                s.settimeout(3)
                print(f"Terhubung ke {HOST}:{PORT} (Modbus), membaca reg{REG}")
                update(connected=True)
                while True:
                    tid = (tid + 1) & 0xFFFF
                    s.sendall(struct.pack(">HHHBBHH", tid, 0, 6, UNIT, FN, REG, 1))
                    head = recv_exact(s, 7)
                    length = struct.unpack(">H", head[4:6])[0]
                    body = recv_exact(s, length - 1)
                    if body[0] & 0x80:
                        update(raw=f"Ditolak, kode error {body[1]}", connected=True)
                    else:
                        r = struct.unpack(">h" if SIGNED else ">H", body[2:4])[0]
                        update(raw=f"reg{REG} = {r}", value=r / DIV,
                               ts=int(time.time() * 1000), connected=True)
                    time.sleep(POLL_S)
        except OSError as e:
            print("Error timbangan:", e)
        update(connected=False)
        print("Terputus, mencoba lagi dalam 3 detik...")
        time.sleep(3)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            seen = -1
            try:
                while True:
                    with cond:
                        if version == seen:
                            cond.wait(timeout=15)
                        snapshot = json.dumps(latest)
                        changed = version != seen
                        seen = version
                    msg = f"data: {snapshot}\n\n" if changed else ": ping\n\n"
                    self.wfile.write(msg.encode())
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                return
        elif self.path == "/api/latest":
            body = json.dumps(latest).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(body)
        else:
            try:
                with open(os.path.join(BASE, "index.html"), "rb") as f:
                    body = f.read()
            except FileNotFoundError:
                self.send_error(404, "index.html tidak ditemukan di folder yang sama")
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(body)


if __name__ == "__main__":
    threading.Thread(target=scale_loop, daemon=True).start()
    print(f"Buka http://localhost:{WEB_PORT}")
    ThreadingHTTPServer(("0.0.0.0", WEB_PORT), Handler).serve_forever()
