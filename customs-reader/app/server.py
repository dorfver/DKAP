"""DK AP portal v48b - customs reader service (Decision Log 4.11 / 4.12).

Reads one ICEGATE Bill of Entry or Shipping Bill PDF and returns its data as JSON. Internal to the portal server:
the portal container calls it on the compose network (http://customs-reader:8090); no port is published.

  POST /read     body = the PDF bytes            -> 200 {"ok": true, "reader": "...", "doc": {...}}
                                                  -> 422 {"ok": false, "error": "..."} (not an ICEGATE BOE / SB copy, damaged file)
  GET  /health                                    -> 200 {"ok": true, "reader": "..."}

The reader is the one validated on 774 BOEs and 16 shipping bills on 11-Dec-2026 (customs_reader.py + boe_parser.py,
pypdf 7.1.1). Nothing is stored here; the portal keeps the file and the result."""
import json, os, sys, tempfile, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
CONFIG = os.environ.get('CUSTOMS_CONFIG_DIR', os.path.join(HERE, '..', 'config'))

import boe_parser as bp            # noqa: E402
import customs_reader as cr        # noqa: E402

bp.SEZ_MASTER = bp.load_sez_master(os.path.join(CONFIG, 'sez_units.csv'))
bp.OUR_PANS = bp.load_our_pans(os.path.join(CONFIG, 'our_pans.csv'))

READER = 'customs-reader 1.0 (v48b, pypdf %s)'
try:
    import pypdf
    READER = READER % pypdf.__version__
except Exception:  # pragma: no cover
    READER = READER % 'missing'

MAX_BYTES = int(os.environ.get('CUSTOMS_MAX_MB', '25')) * 1024 * 1024


def read_pdf(data: bytes) -> dict:
    """Parse the PDF bytes; raises ValueError when it is not an ICEGATE BOE / SB copy."""
    if not data.startswith(b'%PDF'):
        raise ValueError('Not a PDF file')
    fd, path = tempfile.mkstemp(suffix='.pdf')
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
        d = cr.parse_any(path)
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    d.pop('file', None)
    d.pop('path', None)
    return d


class Handler(BaseHTTPRequestHandler):
    server_version = 'dk-customs-reader/1.0'

    def _send(self, code: int, body: dict):
        raw = json.dumps(body, default=str).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path.rstrip('/') == '/health':
            return self._send(200, {'ok': True, 'reader': READER})
        return self._send(404, {'ok': False, 'error': 'Not found'})

    def do_POST(self):
        if self.path.rstrip('/') != '/read':
            return self._send(404, {'ok': False, 'error': 'Not found'})
        n = int(self.headers.get('Content-Length') or 0)
        if n <= 0 or n > MAX_BYTES:
            return self._send(413 if n > MAX_BYTES else 400, {'ok': False, 'error': f'File size {n} bytes not accepted'})
        data = self.rfile.read(n)
        try:
            return self._send(200, {'ok': True, 'reader': READER, 'doc': read_pdf(data)})
        except ValueError as e:
            return self._send(422, {'ok': False, 'reader': READER, 'error': str(e)})
        except Exception as e:  # damaged or unexpected layout: the portal lists it under Not readable
            traceback.print_exc()
            return self._send(422, {'ok': False, 'reader': READER, 'error': f'{type(e).__name__}: {e}'[:300]})

    def log_message(self, fmt, *args):  # one short line per request on stdout (docker logs)
        sys.stdout.write('%s %s\n' % (self.address_string(), fmt % args))


def main():
    port = int(os.environ.get('PORT', '8090'))
    srv = ThreadingHTTPServer(('0.0.0.0', port), Handler)
    print(f'{READER} listening on {port}', flush=True)
    srv.serve_forever()


if __name__ == '__main__':
    main()
