"""One foreground official client and one private HTTP exchange queue per PTY."""
import base64
import errno
import fcntl
import hashlib
import http.server
import json
import os
import pathlib
import pty
import queue
import re
import select
import shlex
import signal
import socket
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
    settings={
        'model_provider':'relay','model_providers.relay.name':'Relay',
        'model_providers.relay.base_url':'http://127.0.0.1:%s/v1'%port,
        'model_providers.relay.wire_api':'responses','model_providers.relay.requires_openai_auth':False,
        'model_providers.relay.request_max_retries':0,'model_providers.relay.stream_max_retries':0,
        'model_providers.relay.supports_websockets':False,'web_search':'live' if q.get('search') else 'disabled',
        'features.apps':False,'features.plugins':False,'features.hooks':False,'features.multi_agent':False,
        'features.shell_tool':native,'features.unified_exec':native,'features.skip_host_skill_discovery':True,
        'features.goals':False,'features.image_generation':False,'features.view_image':False,'features.memories':False,
        'history.persistence':'none','analytics.enabled':False,'feedback.enabled':False,'project_doc_max_bytes':0,
        'check_for_update_on_startup':False,
    }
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
        if os.environ.get('RELAY_PRIVATE_LOOPBACK') == '1':
            settings['mcp_servers.box.args'].append('--private-loopback')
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


class CommandGate:
    """One synchronous MCP request, one reply on its own private connection."""
    def __init__(self, home, name='command.sock'):
        self.path = str(pathlib.Path(home) / name)
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.peer = self.pending = self.checked = None
        self.seen = set()
        try:
            self.listener.bind(self.path)
            self.listener.listen(1)
            self.listener.setblocking(False)
        except BaseException:
            self.listener.close()
            raise

    def observe(self, event):
        # The MCP server queues its digest before appending the request to the
        # journal. Binding both prevents a stale or unrelated reply channel.
        execution = event.get('execution_id')
        if self.pending:
            # Another client cannot displace the approval already on screen.
            with self.listener.accept()[0] as other:
                try:
                    other.setblocking(False)
                    other.recv(33)
                    other.sendall(b'B')
                except OSError:
                    pass
            return False
        if (event.get('state') != 'requested' or
                not isinstance(execution, str) or len(execution) != 32 or
                any(ch not in '0123456789abcdef' for ch in execution) or execution in self.seen):
            raise ValueError('invalid or duplicate command request')
        raw = json.dumps(event, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
        peer, _ = self.listener.accept()
        try:
            peer.setblocking(False)
            if peer.recv(33) != hashlib.sha256(raw).digest():
                raise ValueError('command request mismatch')
        except BaseException:
            peer.close()
            raise
        self.seen.add(execution)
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

    def step_packet(self, q):
        # Bind the preflight return value to the same authenticated request.
        # A normal execution permit can only receive a one-byte decision.
        if self.pending.get('method') != 'relay_step':
            if 'step_reply' in q:
                raise ValueError('unexpected step reply')
            return None
        reply = q.get('step_reply')
        if not isinstance(reply, str) or not 0 < len(reply.encode()) <= 120000:
            raise ValueError('invalid step reply')
        data = json.loads(reply)
        fields = {'name', 'args'} if q['permit']['allow'] else {'error'}
        if not isinstance(data, dict) or set(data) != fields:
            raise ValueError('step reply does not match decision')
        return b'S' + reply.encode()

    def answer(self, allow, expired=False, *, step=None):
        peer = self.peer
        self.peer = self.pending = self.checked = None
        with peer:
            try:
                peer.sendall(step if step is not None else b'T' if expired else b'1' if allow else b'0')
            except (BrokenPipeError, ConnectionResetError):
                pass

    def close(self):
        if self.peer is not None:
            self.peer.close()
        self.peer = self.pending = self.checked = None
        self.listener.close()


def local_server():
    # Two CLI instances may coexist while preparing a replacement. Use a
    # reserved range excluded from command-side TCP access by Landlock.
    private = os.environ.get('RELAY_PRIVATE_LOOPBACK') == '1'
    for port in range(1024, 1040) if private else (0,):
        try:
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
        structured = structured_commands(q)
        event_id = uuid.uuid4().hex
        self.report = pathlib.Path('/tmp/relay-events-' + event_id + '.jsonl')
        self.server = local_server()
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
                self.permits = CommandGate(self.home.name, 'permit.sock')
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
                    out.write('#!/bin/sh\nexec ' + shlex.join(fixed) + ' "$@"\n')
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
        permit = q.get('permit')
        if permit is not None:
            if not permits or q.get('op') != 'poll':
                raise ValueError('no tool gate')
            permits.checked = True
            permits.validate(permit)
            step = permits.step_packet(q)
        elif 'step_reply' in q:
            raise ValueError('step reply without a permit request')
        interrupt = q.get('interrupt')
        if interrupt and permits and interrupt in self.running:
            pathlib.Path(self.home.name, 'stop-' + interrupt).touch(mode=0o600)
        allow = None
        if decisions:
            if not gate or q.get('op') != 'poll':
                raise ValueError('no command channel')
            allow = gate.validate(decisions[0])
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
                        self.running.add(event['execution_id'])
                    else:
                        self.running.discard(event['execution_id'])
            if permit is not None:
                connected = not self.server.disconnected.is_set()
                permits.answer(permit['allow'] and connected, step=step if connected else None)
            results = [e for e in results if e.get('tool') != 'box_catalog']
        return dict(request=request, events=results, box_methods=getattr(self, 'catalog', None),
                    terminal=base64.b64encode(out).decode(),
                    finished=bool(pid), code=os.waitstatus_to_exitcode(rc) if pid else None,
                    keyCapacity=65536-len(self.pending), disconnected=self.server.disconnected.is_set(),
                    frameCapacity=32-self.reply.qsize() if self.reply else 32)
