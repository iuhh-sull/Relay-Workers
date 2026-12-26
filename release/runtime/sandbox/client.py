"""One foreground official client. Route each concurrent HTTP exchange by its private ID."""
import base64
import errno
import hashlib
import http.server
import json
import os
import pathlib
import queue
import re
import select
import shlex
import signal
import socket
import struct
import tempfile
import threading
import time
import uuid

# Argument generation and frozen Skill validation also run on the Windows host.
if os.name == 'posix':
    import fcntl
    import pty
    import termios


def agent_limits(q):
    settings = q.get('agents')
    if settings is None:
        return None
    limits = {'max_threads': 8, 'max_depth': 4, 'concurrency': 8}
    if (type(settings) is not dict or set(settings) != set(limits) | {'enabled'} or
            type(settings['enabled']) is not bool or any(
                type(settings[k]) is not int or not 1 <= settings[k] <= upper
                for k, upper in limits.items())):
        raise ValueError('invalid agent budget')
    return settings if settings['enabled'] else None


class Exchanges(http.server.ThreadingHTTPServer):
    # The PTY remains single-owner. Each HTTP worker only sees its own reply
    # queue; it cannot take frames, keystrokes, or journal events from a peer.
    daemon_threads = True
    request_queue_size = 16

    def __init__(self, address, handler, capacity):
        self.admission = threading.BoundedSemaphore(capacity)
        self.lock = threading.Lock()
        self.live = {}
        self.peers = {}
        self.cancelled = set()
        self.requests = queue.Queue(maxsize=capacity)
        super().__init__(address, handler)

    def process_request(self, request, address):
        if not self.admission.acquire(False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except BaseException:
            self.admission.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.admission.release()

    def submit(self, request, replies, connection):
        peer = select.poll()
        peer.register(connection, select.POLLERR | select.POLLHUP | select.POLLRDHUP)
        with self.lock:
            if self.stopping.is_set():
                raise queue.Full()
            rid = uuid.uuid4().hex
            request['exchange_id'] = rid
            self.requests.put_nowait(request)
            self.live[rid] = replies
            self.peers[rid] = peer
            return rid

    def retire(self, rid, complete):
        with self.lock:
            self.peers.pop(rid, None)
            if self.live.pop(rid, None) is not None and not complete:
                self.cancelled.add(rid)

    def peer_closed(self, rid):
        with self.lock:
            return rid not in self.live or rid in self.peers and self.peers[rid].poll(0)

    def deliver(self, frames):
        with self.lock:
            seen = set()
            for frame in frames:
                rid = frame.get('exchange_id')
                if (rid not in self.live and rid not in self.cancelled) or rid in seen:
                    raise ValueError('unknown exchange or duplicate frame')
                seen.add(rid)
            for frame in frames:
                replies = self.live.get(frame['exchange_id'])
                if replies is not None:
                    replies.put_nowait(frame)
                    # EOF after the CLI receives a complete response is normal.
                    # The writer still reports an actual failed final write.
                    if frame.get('end', True):
                        self.peers.pop(frame['exchange_id'], None)

    def next_request(self):
        with self.lock:
            while not self.requests.empty():
                request = self.requests.get_nowait()
                if request['exchange_id'] in self.live:
                    return request
        return None

    def status(self):
        with self.lock:
            # An interrupted thread may already have posted its follow-up
            # before the old HTTP worker wakes. Report EOF in this same poll,
            # so the host retires the old exchange before routing the new one.
            for rid, peer in tuple(self.peers.items()):
                if peer.poll(0):
                    del self.peers[rid]
                    self.cancelled.add(rid)
                    replies = self.live.pop(rid)
                    try:
                        replies.put_nowait(None)
                    except queue.Full:
                        pass
            cancelled = list(self.cancelled)
            self.cancelled.clear()
            return dict(exchange_capacity={rid: q.maxsize-q.qsize() for rid, q in self.live.items()},
                        cancelled_exchanges=cancelled)

    def wake_all(self):
        with self.lock:
            for replies in self.live.values():
                try:
                    replies.put_nowait(None)
                except queue.Full:
                    pass


class Local(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.connection.settimeout(20)
        try:
            size = int(self.headers.get('content-length', 0))
        except ValueError:
            size = 0
        # The host enforces each site's smaller limit after rewriting the payload.
        if size > 32 * 1024 * 1024:
            self.send_error(413, 'Request exceeds 32 MiB. Use Compact or reduce attachments')
            return
        if self.path != '/v1/responses' or not 0 < size:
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
        parallel = isinstance(self.server, Exchanges)
        rid = None
        first = True
        complete = False
        try:
            if parallel:
                rid = self.server.submit(req, replies, self.connection)
            else:
                self.server.awaiting = replies
                self.server.requests.put_nowait((req, replies))
            heartbeat = time.monotonic() + 10
            while not self.server.stopping.is_set():
                try:
                    reply = replies.get(timeout=.15 if parallel else 10)
                except queue.Empty:
                    if parallel and self.server.peer_closed(rid):
                        return
                    if first or time.monotonic() < heartbeat:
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
                heartbeat = time.monotonic() + 10
                if reply.get('end', True):
                    complete = True
                    return
        except queue.Full:
            self.send_error(503, 'Relay queue full')
        except OSError:
            if not parallel:
                self.server.disconnected.set()
        finally:
            if parallel:
                self.server.retire(rid, complete)
            else:
                self.server.awaiting = None


def structured_commands(q):
    mode = q.get('structured', False)
    if type(mode) is not bool or mode and q.get('access') != 'exec':
        raise ValueError('structured commands require execution permission')
    return mode


def private_skills(home, skills):
    """Materialize just the frozen Markdown documents in a fresh CLI home."""
    if type(skills) is not list or len(skills) > 64:
        raise ValueError('invalid skills')
    if not skills:
        return
    selected = {}
    total = 0
    for item in skills:
        if type(item) is not dict or set(item) != {'id', 'text', 'sha256'}:
            raise ValueError('invalid skill')
        name, text = item['id'], item['text']
        if (type(name) is not str or len(name) > 64 or name in selected or
                not re.fullmatch('[a-z0-9]+(?:-[a-z0-9]+)*', name) or type(text) is not str):
            raise ValueError('invalid skill identity')
        data = text.encode('utf-8')
        total += len(data)
        if (not data or len(data) > 32768 or total > 131072 or
                hashlib.sha256(data).hexdigest() != item['sha256']):
            raise ValueError('invalid skill content')
        selected[name] = data
    root = pathlib.Path(home) / 'skills'
    root.mkdir(mode=0o700)
    for name, data in selected.items():
        folder = root / name
        folder.mkdir(mode=0o700)
        with (folder / 'SKILL.md').open('xb') as output:
            output.write(data)


def arguments(q, port, event_id, command_socket=None, tool_socket=None):
    structured = structured_commands(q)
    if structured != bool(command_socket):
        raise ValueError('missing or unexpected command channel')
    native = q.get('native_exec', False)
    if type(native) is not bool or native and (q.get('access') != 'exec' or structured or not tool_socket):
        raise ValueError('native execution requires a gated execution copy')
    dynamic = q.get('dynamic_steps', False)
    if type(dynamic) is not bool or dynamic and not native:
        raise ValueError('dynamic steps require gated native execution')
    agents = agent_limits(q)
    settings={
        'model_provider':'relay','model_providers.relay.name':'Relay',
        'model_providers.relay.base_url':'http://127.0.0.1:%s/v1'%port,
        'model_providers.relay.wire_api':'responses','model_providers.relay.requires_openai_auth':False,
        'model_providers.relay.request_max_retries':0,'model_providers.relay.stream_max_retries':0,
        'model_providers.relay.supports_websockets':False,'web_search':'live' if q.get('search') else 'disabled',
        'features.apps':False,'features.plugins':False,'features.hooks':False,'features.multi_agent':bool(agents),
        'features.multi_agent_v2':False,
        'features.shell_tool':native,'features.unified_exec':native,'features.skip_host_skill_discovery':True,
        'features.goals':False,'features.image_generation':False,'features.view_image':False,'features.memories':False,
        'history.persistence':'none','analytics.enabled':False,'feedback.enabled':False,'project_doc_max_bytes':0,
        'check_for_update_on_startup':False,
    }
    # SSE comments alone do not reset the CLI's stream idle timer while
    # Relay backs off. Retry ownership stays with Relay, never with the CLI.
    if q.get('continuous_retry') is True:
        settings['model_providers.relay.stream_idle_timeout_ms'] = 900000
    if agents:
        # In CLI 0.177.4 the V1 count excludes the parent. V2 does not
        # implement max_depth; keep the explicitly selected depth effective.
        settings.update({'agents.enabled':True,
                         'agents.max_concurrent_threads_per_session':agents['max_threads'],
                         'agents.max_depth':agents['max_depth']})
    if native:
        # unified_exec owns PTYs, session ids, timeout and stdin. The image
        # already runs in bwrap --disable-userns. Never try to nest bwrap.
        settings.update({'features.shell_snapshot': False, 'features.shell_snapshot_v2': False,
                         'features.unified_exec_tty': True, 'allow_login_shell': False,
                         'shell_environment_policy.set.RELAY_TASK_SHELL': str(pathlib.Path(tool_socket).with_name('bash'))})
    allowed_options = {
        'model_auto_compact_token_limit': lambda v: type(v) is int and 1 <= v <= 100000000,
        'model_auto_compact_token_limit_scope': lambda v: v in ('total', 'body_after_prefix'),
        'model_post_turn_compact_threshold_percent': lambda v: type(v) is int and 0 <= v <= 100,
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
        if structured or tool_socket:
            settings['mcp_servers.box.args'].append(command_socket or '')
        if tool_socket:
            settings['mcp_servers.box.args'].append(tool_socket)
        if dynamic:
            settings['mcp_servers.box.args'].append('--dynamic-steps')
        if agents and tool_socket:
            settings['mcp_servers.box.args'].append('--agent-permits')
        if os.environ.get('RELAY_PRIVATE_LOOPBACK') == '1':
            settings['mcp_servers.box.args'].append('--private-loopback')
        for flag in ('RELAY_GPU_ACTIVE', 'RELAY_WORKSPACE_CLI', 'RELAY_PACKAGES'):
            if native and os.environ.get(flag) == '1':
                settings['mcp_servers.box.env.' + flag] = '1'
        settings['mcp_servers.box.tool_timeout_sec']=86400
        settings['mcp_servers.box.required']=True
        # Only methods granted by the explicit, per-task confirmation.
        # The raw CLI path opener cannot enforce the copy's no-link policy.
        # Expose the same operation via the per-call read gate instead.
        allowed=['list_files','read_file','view_image']
        if q['access'] in ('write','exec'):allowed.extend(['write_file','edit_file','apply_patch'])
        if q['access']=='exec':allowed.append('run')
        if dynamic:allowed.append('relay_step')
        for tool in allowed:settings['mcp_servers.box.tools.'+tool+'.approval_mode']='approve'
    args=['/usr/local/bin/codex','--sandbox','danger-full-access' if native else 'read-only',
          '--model',q['model'],'--cd','/work','--ask-for-approval','never' if native else 'on-request']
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


class RequestChannels:
    """One private connection per journal request. Both arrival orders are independent."""
    capacity = 512

    def __init__(self, home, name):
        self.path = str(pathlib.Path(home) / name)
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.waiting = {}
        self.peers = {}
        self.seen = set()
        try:
            self.listener.bind(self.path)
            self.listener.listen(self.capacity)
            self.listener.setblocking(False)
        except BaseException:
            self.listener.close()
            raise

    @staticmethod
    def digest(event):
        raw = json.dumps(event, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
        return hashlib.sha256(raw).digest()

    def accept_ready(self):
        # A client connects, sends a digest, then appends its journal row.
        # A different client can complete all three between any two steps.
        now = time.monotonic()
        for digest, (peer, deadline) in list(self.peers.items()):
            if now >= deadline:
                self.peers.pop(digest)
                peer.close()
        for _ in range(self.capacity):
            try:
                peer, _ = self.listener.accept()
            except BlockingIOError:
                break
            except ConnectionAbortedError:
                continue
            except OSError as exc:
                if exc.errno in (errno.EMFILE, errno.ENFILE):
                    break
                raise
            if len(self.waiting) + len(self.peers) >= self.capacity:
                peer.close()
                continue
            peer.setblocking(False)
            self.waiting[peer] = now + 5
        for peer, deadline in list(self.waiting.items()):
            try:
                digest = peer.recv(33)
            except BlockingIOError:
                if now < deadline:
                    continue
                digest = None
            except OSError:
                digest = None
            self.waiting.pop(peer)
            if not digest or len(digest) != 32 or digest in self.peers:
                peer.close()
                continue
            self.peers[digest] = (peer, now + 30)

    def match(self, event, kind):
        execution = event.get('execution_id')
        if (event.get('tool') != kind or event.get('state') != 'requested' or
                not isinstance(execution, str) or not re.fullmatch('[0-9a-f]{32}', execution) or
                execution in self.seen or len(self.seen) >= 100000):
            raise ValueError('invalid or duplicate request')
        self.seen.add(execution)
        digest = self.digest(event)
        if digest not in self.peers:
            self.accept_ready()
        match = self.peers.pop(digest, None)
        if match is None:
            # The journal is written after the packet. A missing packet
            # cannot be recovered by substituting another ready client.
            return None
        peer, _ = match
        try:
            # EOF or another packet before the decision invalidates the channel.
            peer.recv(1, socket.MSG_PEEK)
        except BlockingIOError:
            return peer
        except OSError:
            pass
        peer.close()
        return None

    def close(self):
        for peer in self.waiting:
            peer.close()
        for peer, _ in self.peers.values():
            peer.close()
        self.waiting.clear()
        self.peers.clear()
        self.listener.close()


class CommandGate(RequestChannels):
    """A concurrent request cannot displace the one command under review."""
    capacity = 32

    def __init__(self, home, name='command.sock'):
        super().__init__(home, name)
        self.peer = self.pending = self.checked = None

    def observe(self, event):
        peer = self.match(event, 'command_policy')
        if peer is None:
            return False
        if self.pending:
            with peer:
                try:
                    peer.sendall(b'B')
                except OSError:
                    pass
            return False
        self.peer, self.pending, self.checked = peer, event, None
        return True

    def review(self, q, check):
        # Invalid or forbidden checks latch a denial for this request. A new
        # command needs its own request, even if the argument list is identical.
        if not self.pending or self.checked is False:
            raise ValueError('no reviewable command')
        self.checked = False
        if set(q) != {'op', 'rules', 'argv'} or q['argv'] != self.pending['argv']:
            raise ValueError('policy request mismatch')
        result = check(q['rules'], q['argv'])
        self.checked = result['decision'] in ('allow', 'prompt')
        return result

    def validate(self, decision):
        if (not self.pending or not isinstance(decision, dict) or set(decision) != {'execution_id', 'allow'} or
                decision['execution_id'] != self.pending['execution_id'] or type(decision['allow']) is not bool or
                decision['allow'] and self.checked is not True):
            raise ValueError('invalid command decision')
        return decision['allow']

    def answer(self, allow, expired=False):
        peer = self.peer
        self.peer = self.pending = self.checked = None
        with peer:
            try:
                peer.sendall(b'T' if expired else b'1' if allow else b'0')
            except OSError:
                pass

    def close(self):
        if self.peer is not None:
            self.peer.close()
        self.peer = self.pending = self.checked = None
        super().close()


class PermitGate(RequestChannels):
    """Match concurrent one-use permits by authenticated request digest."""
    def __init__(self, home, name='permit.sock'):
        super().__init__(home, name)
        self.pending = {}

    def observe(self, event):
        peer = self.match(event, 'tool_permit')
        if peer is None:
            return False
        if len(self.pending) >= self.capacity:
            peer.close()
            return False
        self.pending[event['execution_id']] = (event, peer)
        return True

    @staticmethod
    def step_packet(event, decision):
        reply = decision.get('step_reply')
        if event.get('method') != 'relay_step':
            if 'step_reply' in decision:
                raise ValueError('unexpected step reply')
            return None
        if not isinstance(reply, str) or not 0 < len(reply.encode()) <= 120000:
            raise ValueError('invalid step reply')
        data = json.loads(reply)
        fields = {'name', 'args'} if decision['allow'] else {'error'}
        if not isinstance(data, dict) or set(data) != fields:
            raise ValueError('step reply does not match decision')
        return b'S' + reply.encode()

    def prepare(self, decisions):
        if not isinstance(decisions, list) or len(decisions) > 64:
            raise ValueError('invalid permit batch')
        prepared, seen = [], set()
        for decision in decisions:
            if (not isinstance(decision, dict) or
                    set(decision) - {'execution_id', 'allow', 'step_reply'} or
                    set(decision) - {'step_reply'} != {'execution_id', 'allow'} or
                    type(decision['allow']) is not bool):
                raise ValueError('invalid permit decision')
            execution = decision['execution_id']
            if not isinstance(execution, str) or execution in seen or execution not in self.pending:
                raise ValueError('unknown or duplicate permit decision')
            seen.add(execution)
            event, peer = self.pending[execution]
            prepared.append((execution, peer, decision['allow'], self.step_packet(event, decision)))
        return prepared

    def answer(self, prepared, connected=True, undelivered=None):
        for execution, peer, allow, step in prepared:
            if execution not in self.pending or self.pending[execution][1] is not peer:
                raise ValueError('stale permit decision')
        granted_runs = set()
        for execution, peer, allow, step in prepared:
            event, _ = self.pending.pop(execution)
            with peer:
                try:
                    peer.sendall(step if connected and step is not None else
                                 b'1' if connected and allow else b'0')
                except OSError:
                    # A cancelled client must not discard other decisions.
                    if allow and step is None and undelivered is not None:
                        undelivered.append(execution)
                    continue
                if not connected and allow and step is None and undelivered is not None:
                    undelivered.append(execution)
                if connected and allow and event['method'] == 'run':
                    granted_runs.add(execution)
        return granted_runs

    def close(self):
        for _, peer in self.pending.values():
            peer.close()
        self.pending.clear()
        super().close()


def local_server(capacity=0):
    # Two CLI instances may coexist while preparing a replacement. Use a
    # reserved range excluded from command-side TCP access by Landlock.
    private = os.environ.get('RELAY_PRIVATE_LOOPBACK') == '1'
    for port in range(1024, 1039) if private else (0,):
        try:
            if capacity:
                return Exchanges(('127.0.0.1', port), Local, capacity)
            return http.server.HTTPServer(('127.0.0.1', port), Local, bind_and_activate=True)
        except OSError as exc:
            if exc.errno != errno.EADDRINUSE:
                raise
    raise OSError(errno.EADDRINUSE, 'private control ports busy')


class Terminal:
    def __init__(self, q):
        self.reply = None
        self.pending = bytearray()
        self.dimensions = None
        self.offset = 0
        self.closed = False
        self.ready = False
        self.gate = None
        self.permits = None
        self.catalog = None
        self.running = set()
        self.starting = set()
        structured = structured_commands(q)
        event_id = uuid.uuid4().hex
        self.report = pathlib.Path('/tmp/relay-events-' + event_id + '.jsonl')
        agents = agent_limits(q)
        self.server = local_server(agents['max_threads'] + 2) if agents else local_server()
        if not agents:
            self.server.requests = queue.Queue(maxsize=1)
        self.server.awaiting = None
        self.server.stopping = threading.Event()
        self.server.disconnected = threading.Event()
        self.home = None
        try:
            self.home = tempfile.TemporaryDirectory(prefix='relay-session-', dir='/tmp')
            private_skills(self.home.name, q.get('native_skills', []))
            # Codex creates temporary launcher shims only when CODEX_HOME is
            # outside its process temp directory. Keep both on this private tmpfs.
            temporary = pathlib.Path(self.home.name) / 'scratch'
            temporary.mkdir(mode=0o700)
            if structured:
                self.gate = CommandGate(self.home.name)
            if q.get('tool_gate') and q.get('access'):
                self.permits = PermitGate(self.home.name)
            args = arguments(q, self.server.server_address[1], event_id,
                             self.gate.path if self.gate else None, self.permits.path if self.permits else None)
            env = dict(os.environ, HOME=self.home.name, CODEX_HOME=self.home.name,
                       TMPDIR=str(temporary), TMP=str(temporary), TEMP=str(temporary),
                       RUST_LOG='error', TERM='xterm-256color', COLORTERM='truecolor')
            if q.get('native_exec'):
                shell = pathlib.Path(self.home.name, 'bash')
                fixed = ['/usr/bin/python3', '-I', '-B', '/tmp/command.py', '--native',
                         event_id, self.permits.path, '/work',
                         '1' if os.environ.get('RELAY_PRIVATE_LOOPBACK') == '1' else '0']
                with shell.open('x') as out:
                    out.write('#!/bin/sh\n')
                    for flag in ('RELAY_GPU_ACTIVE', 'RELAY_WORKSPACE_CLI', 'RELAY_PACKAGES'):
                        out.write('export ' + flag + '=' + ('1' if os.environ.get(flag) == '1' else '0') + '\n')
                    out.write('exec ' + shlex.join(fixed) + ' "$@"\n')
                shell.chmod(0o700)
            pid, fd = foreground_pty(args, env)
        except BaseException:
            if self.permits:
                self.permits.close()
            if self.gate:
                self.gate.close()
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
        if self.gate:
            self.gate.close()
        if self.permits:
            self.permits.close()
        # A switched-out process may have posted the next request before
        # ownership changed. Wake its HTTP handler without sending a reply.
        if isinstance(self.server, Exchanges):
            self.server.wake_all()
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
            fd = os.open(self.report, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return results, False
        with os.fdopen(fd, 'r+b') as f:
            fcntl.flock(fd,fcntl.LOCK_EX)
            size = os.fstat(fd).st_size
            if size < self.offset:
                raise ValueError('invalid tool log size')
            f.seek(self.offset)
            # JSON escaping of a valid 32 KiB argv can take up to 6x its
            # original size. Keep the old line limit for all other receipts.
            limit = 204800 if getattr(self, 'gate', None) else 64000
            for _ in range(64):
                raw = f.readline(limit)
                if not raw:
                    break
                if not raw.endswith(b'\n'):
                    if len(raw)<limit:
                        break
                    while raw and not raw.endswith(b'\n'):
                        raw=f.readline(limit)
                    self.offset=f.tell()
                    results.append(dict(tool='journal', state='truncated', uncertain=True))
                    continue
                try:
                    event=json.loads(raw)
                    if not isinstance(event,dict):
                        raise ValueError()
                except (ValueError,UnicodeError):
                    event=dict(tool='journal',state='invalid',uncertain=True)
                if event.get('tool')!='command_policy' and len(raw)>=64000:
                    event.pop('stdout',None)
                    event.pop('command',None)
                    event['truncated']=True
                results.append(event)
                self.offset = f.tell()
            if self.offset==size and size>=8388608:
                os.ftruncate(fd,0)
                self.offset=size=0
        return results, self.offset < size

    def poll(self, q):
        if self.closed:
            raise ValueError('closed')
        decisions = q.get('decisions', [])
        if not isinstance(decisions, list) or len(decisions) > 1:
            raise ValueError('invalid decision batch')
        gate = getattr(self, 'gate', None)
        permits = getattr(self, 'permits', None)
        if q.get('permits') is not None and q.get('permit') is not None:
            raise ValueError('conflicting permit batches')
        permit_answers = q.get('permits')
        if permit_answers is None:
            legacy = q.get('permit')
            if legacy is None and 'step_reply' in q:
                raise ValueError('step reply without a permit request')
            permit_answers = ([{**legacy, **({'step_reply': q['step_reply']} if 'step_reply' in q else {})}]
                              if legacy is not None else [])
        if permit_answers:
            if not permits or q.get('op') != 'poll':
                raise ValueError('no tool gate')
            prepared_permits = permits.prepare(permit_answers)
        else:
            prepared_permits = []
        if 'step_reply' in q and q.get('permits') is not None:
            raise ValueError('step reply without a permit request')
        interrupts = q.get('interrupts', [])
        if not isinstance(interrupts, list) or len(interrupts) > 64 or any(not isinstance(x, str) for x in interrupts):
            raise ValueError('invalid interrupt batch')
        interrupts = list(interrupts)
        if q.get('interrupt') is not None:
            if not isinstance(q['interrupt'], str):
                raise ValueError('invalid interrupt')
            interrupts.append(q['interrupt'])
        allow = None
        if decisions:
            if not gate or q.get('op') != 'poll':
                raise ValueError('no command channel')
            allow = gate.validate(decisions[0])
        request = None
        parallel = isinstance(self.server, Exchanges)
        frames = q.get('frames', [])
        if parallel:
            self.server.deliver(frames)
        for frame in (() if parallel else frames):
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
            if parallel:
                request = self.server.next_request()
            else:
                request, self.reply = self.server.requests.get_nowait()
            self.ready = self.ready or request is not None
        if pid:
            self.close(exited=True)
        elif gate:
            if self.server.disconnected.is_set():
                gate.close()
            else:
                for event in results:
                    if event.get('tool') == 'command_policy':
                        if q.get('op') != 'poll':
                            raise ValueError('candidate cannot request execution')
                        if not gate.observe(event):
                            event.update(tool='journal',state='already_waiting',uncertain=False)
                # Reply only after all frames and journal entries validated.
                if allow is not None:
                    gate.answer(allow,not allow and q.get('approval_timeout') is True)
        undelivered = []
        if permits and not self.closed:
            for event in results:
                if event.get('tool') == 'box_catalog':
                    self.catalog = event['methods']
                elif event.get('tool') == 'tool_permit':
                    if q.get('op') != 'poll':
                        raise ValueError('candidate cannot request execution')
                    if not permits.observe(event):
                        event.update(tool='journal',state='already_waiting',uncertain=False)
                elif event.get('tool') == 'run':
                    if event['state'] == 'started':
                        self.starting.discard(event['execution_id'])
                        self.running.add(event['execution_id'])
                    else:
                        self.starting.discard(event['execution_id'])
                        self.running.discard(event['execution_id'])
            for execution in set(interrupts):
                if execution in self.running or execution in self.starting:
                    pathlib.Path(self.home.name, 'stop-' + execution).touch(mode=0o600)
            if prepared_permits:
                # Register before replying. A cancellation in the next poll
                # must see a grant even if its started row is still in flight.
                connected = not self.server.disconnected.is_set()
                starting = {execution for execution, _, allow, _ in prepared_permits
                            if allow and connected and permits.pending[execution][0].get('method') == 'run'}
                for execution in starting & set(interrupts):
                    pathlib.Path(self.home.name, 'stop-' + execution).touch(mode=0o600)
                self.starting.update(starting)
                granted = permits.answer(prepared_permits, connected=connected, undelivered=undelivered)
                self.starting.difference_update(starting - granted)
            results = [e for e in results if e.get('tool') != 'box_catalog']
        return dict(request=request, events=results, undelivered=undelivered, box_methods=getattr(self, 'catalog', None),
                    terminal=base64.b64encode(out).decode(),
                    finished=bool(pid), code=os.waitstatus_to_exitcode(rc) if pid else None,
                    keyCapacity=65536-len(self.pending), disconnected=self.server.disconnected.is_set(),
                    frameCapacity=32-self.reply.qsize() if self.reply else 32,
                    **(self.server.status() if parallel else {}))
