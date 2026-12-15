"""One foreground official client and one private HTTP exchange queue per PTY."""
import base64
import errno
import fcntl
import http.server
import json
import os
import pathlib
import pty
import queue
import select
import signal
import struct
import tempfile
import termios
import threading
import uuid


class Local(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.connection.settimeout(20)
        try:
            size = int(self.headers.get('content-length', 0))
        except ValueError:
            size = 0
        if self.path != '/v1/responses' or not 0 < size <= 2097152:
            self.send_error(400)
            return
        body = self.rfile.read(size)
        if len(body) != size:
            return
        replies = queue.Queue(maxsize=32)
        fields = ['user-agent', 'originator', 'openai-beta', 'version', 'session_id',
                  'x-codex-turn-metadata', 'x-codex-beta-features', 'x-codex-window-id',
                  'x-codex-turn-state', 'x-responsesapi-include-timing-metrics']
        req = dict(relay=True, headers={k: self.headers[k] for k in fields if k in self.headers},
                   body=base64.b64encode(body).decode())
        self.server.awaiting = replies
        first = True
        try:
            self.server.requests.put_nowait((req, replies))
            while not self.server.stopping.is_set():
                try:
                    reply = replies.get(timeout=10)
                except queue.Empty:
                    if first:
                        continue
                    reply = dict(code=200, data='OiBrZWVwLWFsaXZlCgo=', end=False)
                if reply is None or self.server.stopping.is_set():
                    return
                if first:
                    self.send_response(reply['code'])
                    self.send_header('Content-Type', 'text/event-stream' if reply['code'] == 200 else 'application/json')
                    self.send_header('Connection', 'close')
                    self.end_headers()
                    first = False
                self.wfile.write(base64.b64decode(reply['data'], validate=True))
                self.wfile.flush()
                if reply.get('end', True):
                    return
        except OSError:
            self.server.disconnected.set()
        finally:
            self.server.awaiting = None


def arguments(q, port, event_id):
    settings={
        'model_provider':'relay','model_providers.relay.name':'Relay',
        'model_providers.relay.base_url':'http://127.0.0.1:%s/v1'%port,
        'model_providers.relay.wire_api':'responses','model_providers.relay.requires_openai_auth':False,
        'model_providers.relay.request_max_retries':0,'model_providers.relay.stream_max_retries':0,
        'model_providers.relay.supports_websockets':False,'web_search':'live' if q.get('search') else 'disabled',
        'features.apps':False,'features.plugins':False,'features.hooks':False,'features.multi_agent':False,
        'features.shell_tool':False,'features.unified_exec':False,'features.skip_host_skill_discovery':True,
        'features.goals':False,'features.image_generation':False,'features.memories':False,
        'history.persistence':'none','analytics.enabled':False,'feedback.enabled':False,'project_doc_max_bytes':0,
        'check_for_update_on_startup':False,
    }
    allowed_options = {
        'model_context_window': lambda v: type(v) is int and 1024 <= v <= 100000000,
        'model_verbosity': lambda v: v in ('low', 'medium', 'high'),
        'model_reasoning_summary': lambda v: v in ('auto', 'none', 'concise', 'detailed'),
        'tool_output_token_limit': lambda v: type(v) is int and 1 <= v <= 10000000,
        'hide_agent_reasoning': lambda v: type(v) is bool,
    }
    for key, value in q.get('cli', {}).items():
        if key not in allowed_options or not allowed_options[key](value):
            raise ValueError('Invalid frozen CLI setting')
        settings[key] = value
    if q.get('effort'):settings['model_reasoning_effort']=q['effort']
    if q.get('access'):
        settings['mcp_servers.box.command']='/usr/bin/python3'
        settings['mcp_servers.box.args']=['-I','-B','/tmp/bridge.py','mcp',q['access'],event_id]
        settings['mcp_servers.box.tool_timeout_sec']=86400
        settings['mcp_servers.box.required']=True
        # Only methods granted by the explicit, per-task confirmation.
        allowed=['list_files','read_file']
        if q['access'] in ('write','exec'):allowed.append('write_file')
        if q['access']=='exec':allowed.append('run')
        for tool in allowed:settings['mcp_servers.box.tools.'+tool+'.approval_mode']='approve'
    args=['/usr/local/bin/codex','--sandbox','read-only','--model',q['model'],'--cd','/work','--ask-for-approval','on-request']
    for k,v in settings.items():args+=['-c',k+'='+json.dumps(v,separators=(',',':'))]
    if q.get('confirmedPrompt'):
        args+=['--',q['confirmedPrompt']]
    return args


def foreground_pty(args, env):
    """Open the slave after setsid so Codex owns a controlling terminal.

    A rollover can start while the original HTTP thread is still alive. Avoid
    executing Python code after forking that multithreaded process.
    """
    master, slave = pty.openpty()
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 32, 100, 0, 0))
        actions = [(os.POSIX_SPAWN_OPEN, 0, os.ttyname(slave), os.O_RDWR, 0),
                   (os.POSIX_SPAWN_DUP2, 0, 1), (os.POSIX_SPAWN_DUP2, 0, 2)]
        pid = os.posix_spawn(args[0], args, env, file_actions=actions, setsid=True)
        return pid, master
    except BaseException:
        os.close(master)
        raise
    finally:
        os.close(slave)


class Terminal:
    def __init__(self, q):
        self.reply = None
        self.pending = bytearray()
        self.dimensions = None
        self.offset = 0
        self.closed = False
        self.ready = False
        event_id = uuid.uuid4().hex
        self.report = pathlib.Path('/tmp/relay-events-' + event_id + '.jsonl')
        self.server = http.server.HTTPServer(('127.0.0.1', 0), Local, bind_and_activate=True)
        self.server.requests = queue.Queue(maxsize=1)
        self.server.awaiting = None
        self.server.stopping = threading.Event()
        self.server.disconnected = threading.Event()
        self.home = None
        try:
            self.home = tempfile.TemporaryDirectory(prefix='relay-session-', dir='/tmp')
            # Codex creates temporary launcher shims only when CODEX_HOME is
            # outside its process temp directory. Keep both on this private tmpfs.
            temporary = pathlib.Path(self.home.name) / 'scratch'
            temporary.mkdir(mode=0o700)
            args = arguments(q, self.server.server_address[1], event_id)
            env = dict(os.environ, HOME=self.home.name, CODEX_HOME=self.home.name,
                       TMPDIR=str(temporary), TMP=str(temporary), TEMP=str(temporary),
                       RUST_LOG='error', TERM='xterm-256color', COLORTERM='truecolor')
            pid, fd = foreground_pty(args, env)
        except BaseException:
            self.server.server_close()
            if self.home is not None:
                self.home.cleanup()
            raise
        self.pid, self.fd = pid, fd
        os.set_blocking(fd, False)
        self.server.timeout = .05
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def halt(self):
        if not self.closed:
            self.close()

    def serve(self):
        while not self.server.stopping.is_set():
            self.server.handle_request()

    def close(self, exited=False):
        if self.closed:
            return
        self.closed = True
        self.server.stopping.set()
        # A switched-out process may have posted the next request before
        # ownership changed. Wake its HTTP handler without sending a reply.
        waiting = self.server.awaiting
        if waiting is not None:
            try:
                waiting.put_nowait(None)
            except queue.Full:
                pass
        if not exited:
            try:
                os.killpg(self.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(self.pid, 0)
        os.close(self.fd)
        self.thread.join(.2)
        self.server.server_close()
        self.home.cleanup()
        self.report.unlink(missing_ok=True)

    def events(self):
        results = []
        try:
            fd = os.open(self.report, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return results, False
        with os.fdopen(fd, 'rb') as f:
            size = os.fstat(fd).st_size
            if size < self.offset or size > 16777216:
                raise ValueError('invalid tool log size')
            f.seek(self.offset)
            for _ in range(64):
                raw = f.readline(64000)
                if not raw or not raw.endswith(b'\n'):
                    if len(raw) == 64000:
                        raise ValueError('invalid tool record')
                    break
                results.append(json.loads(raw))
                self.offset = f.tell()
        return results, self.offset < size

    def poll(self, q):
        if self.closed:
            raise ValueError('closed')
        request = None
        for frame in q.get('frames', []):
            if self.reply is None:
                raise ValueError('unexpected frame')
            self.reply.put_nowait(frame)
            if frame.get('end', True):
                self.reply = None
        dims = (q['rows'], q['cols'])
        if dims != self.dimensions:
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', *dims, 0, 0))
            self.dimensions = dims
        self.pending.extend(base64.b64decode(q.get('keys', ''), validate=True))
        if len(self.pending) > 65536:
            raise ValueError('keyboard overflow')
        out = b''
        try:
            rd, wr, _ = select.select([self.fd], [self.fd] if self.pending else [], [], .045)
            if wr:
                del self.pending[:os.write(self.fd, self.pending)]
            if rd:
                out = os.read(self.fd, 65536)
        except OSError as exc:
            if exc.errno not in (errno.EAGAIN, errno.EIO):
                raise
        pid, rc = os.waitpid(self.pid, os.WNOHANG)
        # Observe queued requests before reading the execution journal to establish ordering.
        waiting = self.reply is None and not self.server.requests.empty()
        results, more = self.events()
        if waiting and not more and not pid:
            request, self.reply = self.server.requests.get_nowait()
            self.ready = True
        if pid:
            self.close(exited=True)
        return dict(request=request, events=results, terminal=base64.b64encode(out).decode(),
                    finished=bool(pid), code=os.waitstatus_to_exitcode(rc) if pid else None,
                    keyCapacity=65536-len(self.pending), disconnected=self.server.disconnected.is_set(),
                    frameCapacity=32-self.reply.qsize() if self.reply else 32)
