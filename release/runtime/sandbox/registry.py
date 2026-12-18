"""Guest-only HTTP endpoint for download-only requests over the bridge pipe.

It owns no network route, directory mount, registry credential or proxy code.
Only the outer process can validate a public origin and initiate an HTTPS GET.
"""
import base64
import http.server
import json
import queue
import re
import socket
import sys
import threading
import uuid

PORT = 1039
_output = threading.Lock()


def emit(line):
    with _output:
        print(line, flush=True)


class Download(http.server.BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(20)
        super().setup()

    def log_message(self, *_):
        pass

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        if (self.headers.get('Host') != '127.0.0.1:%s' % self.server.server_port
                or len(self.path) > 4096 or not re.fullmatch(r'/[a-z0-9.-]+/\S*', self.path)
                or 'Transfer-Encoding' in self.headers or self.headers.get('Content-Length', '0') != '0'):
            return self.send_error(403)
        job = uuid.uuid4().hex
        inbox = queue.Queue(maxsize=12)
        self.server.active[job] = inbox
        head = self.command == 'HEAD'
        started = done = False
        try:
            self.server.notify(dict(id=job, path=self.path, head=head))
            while True:
                packet = inbox.get(timeout=60)
                if packet is None:
                    raise OSError('closed')
                done = packet.get('end', False)
                if not started:
                    status = packet.get('status')
                    if status != 200:
                        self.send_error(status if status in (403, 404, 413, 429, 502, 504) else 502)
                        break
                    self.send_response(200)
                    self.send_header('Content-Type', packet['content_type'])
                    if 'length' in packet:
                        self.send_header('Content-Length', str(packet['length']))
                    self.send_header('Connection', 'close')
                    self.end_headers()
                    started = True
                elif 'status' in packet:
                    # Stop a truncated download even with no Content-Length.
                    self.connection.shutdown(socket.SHUT_RDWR)
                    break
                if 'data' in packet and not head:
                    self.wfile.write(base64.b64decode(packet['data'], validate=True))
                if done:
                    break
        except (OSError, queue.Empty, ValueError):
            if not started:
                self.send_error(504)
        finally:
            self.server.active.pop(job, None)
            if not done:
                self.server.notify(dict(id=job, cancel=True))


class Registry(http.server.ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 20

    def __init__(self, port=PORT, send=emit):
        super().__init__(('127.0.0.1', port), Download)
        self.send = send
        self.active = {}
        self.slots = threading.BoundedSemaphore(12)
        threading.Thread(target=self.serve_forever, args=(.1,), daemon=True).start()

    def process_request(self, request, client):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client):
        try:
            super().process_request_thread(request, client)
        finally:
            self.slots.release()

    def notify(self, request):
        self.send(json.dumps(dict(registry_request=request), separators=(',', ':')))

    def route(self, packet):
        inbox = self.active.get(packet.get('id'))
        if inbox is None:
            return
        try:
            inbox.put_nowait(packet)
        except queue.Full:
            # A stalled reader must not block PTY, cancellation or other jobs.
            self.active.pop(packet['id'], None)
            while True:
                try:
                    inbox.get_nowait()
                except queue.Empty:
                    break
            inbox.put_nowait(None)

    def lines(self, stream):
        # Keep the normal RPC dispatcher on the main thread, including during
        # exec. A package installation may need replies before exec returns.
        requests = queue.Queue(maxsize=2)

        def read():
            try:
                for line in stream:
                    if line.startswith(b'{"registry_reply":'):
                        self.route(json.loads(line)['registry_reply'])
                    else:
                        requests.put(line)
            finally:
                requests.put(None)

        threading.Thread(target=read, daemon=True).start()
        return iter(requests.get, None)

    def close(self):
        self.shutdown()
        self.server_close()
        for inbox in list(self.active.values()):
            try:
                inbox.put_nowait(None)
            except queue.Full:
                pass
