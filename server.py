#!/usr/bin/env python3
"""TrayCount local server: serves the app and passes the current bill to your phone.

    python3 server.py

No pip installs needed. The AI runs in the browser, not here: this server only
holds one small JSON (the current bill) in memory.
"""
import http.server
import json
import os
import socket
import threading

PORT = int(os.environ.get("PORT", 8000))
ROOT = os.path.dirname(os.path.abspath(__file__))
bill = {"items": [], "unknown": 0, "total": 0, "currency": "₹", "ts": 0}
lock = threading.Lock()


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # no packet is sent; this just picks the Wi-Fi interface
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/api/bill"):
            with lock:
                return self._json(bill)
        if self.path.startswith("/api/info"):
            return self._json({"display": f"http://{lan_ip()}:{PORT}/display.html"})
        return super().do_GET()

    def do_POST(self):
        if self.path != "/api/bill":
            return self._json({"error": "not found"}, 404)
        n = min(int(self.headers.get("Content-Length", 0)), 100_000)
        try:
            data = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self._json({"error": "bad json"}, 400)
        with lock:
            bill.clear()
            bill.update(data)
        return self._json({"ok": True})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    srv = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"Counter (MacBook):   http://localhost:{PORT}")
    print(f"Phone display:       http://{lan_ip()}:{PORT}/display.html   (same Wi-Fi)")
    print("Ctrl+C to stop.")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
