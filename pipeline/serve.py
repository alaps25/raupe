"""Tiny static server for the site (python3 pipeline/serve.py [port]). No dependencies."""
import http.server, socketserver, sys, os, functools
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
SITE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "site")

class H(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".bin": "application/octet-stream", ".geojson": "application/geo+json", ".js": "text/javascript",
                      ".gz": "application/octet-stream"}
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()
    def log_message(self, *a):
        pass

socketserver.ThreadingTCPServer.allow_reuse_address = True
with socketserver.ThreadingTCPServer(("127.0.0.1", PORT), functools.partial(H, directory=SITE)) as srv:
    print(f"http://localhost:{PORT}", flush=True)
    srv.serve_forever()
