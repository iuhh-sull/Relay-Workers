"""Only runs in the private Linux mount and network namespaces."""
import hashlib, uuid, base64, json, os, pathlib, signal, subprocess, sys, tempfile, shutil
root = pathlib.Path('/work')
def checked(p):
    path = (root / p).resolve()
    if not path.is_relative_to(root) or path == root:
        raise ValueError()
    return path

def run(c, seconds):
    with tempfile.TemporaryFile() as log:
        p = subprocess.Popen(['/bin/bash', '--noprofile', '--norc', '-c', c],
                             stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                             start_new_session=True, cwd=root)
        expired = False
        try:
            p.wait(timeout=seconds or None)
        except subprocess.TimeoutExpired:
            expired = True
        finally:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            p.wait()
        log.seek(0)
        out = log.read(24577)
        return dict(code=p.returncode, timeout=expired, stdout=out[:24576].decode('utf-8','replace'), truncated=len(out)>24576)

terminal = candidate = None


def dispatch(q):
    op=q['op']
    global terminal, candidate
    if op in ('open', 'prepare'):
        import runpy
        if candidate or (op == 'open') != (terminal is None):
            raise ValueError('unexpected launch')
        client = runpy.run_path('/tmp/client.py')['Terminal'](q)
        if op == 'open':
            terminal = client
        else:
            candidate = client
        return dict(opened=True)
    if op == 'probe':
        return candidate.poll(q)
    if op == 'halt':
        if terminal:
            terminal.halt()
            terminal = None
        if candidate:
            candidate.close()
            candidate = None
        return dict(halted=True)
    if op == 'discard':
        if candidate:
            candidate.close()
            candidate = None
        return dict(discarded=True)
    if op == 'switch':
        if not candidate or not candidate.ready or candidate.closed or candidate.server.disconnected.is_set():
            raise ValueError('client not ready')
        terminal.close()
        terminal, candidate = candidate, None
        return dict(switched=True)
    if op=='poll':
        return terminal.poll(q)
    if op=='info':
        tools='codex codex-code-mode-host python3 pytest gcc g++ cmake make git rg patch tar zip unzip node rustc java blender ffmpeg convert pdftotext libreoffice tesseract copt_cmd'.split()
        registry=pathlib.Path('/etc/relay-components.json')
        components=json.loads(registry.read_text()) if registry.is_file() else {}
        for entry in components.values():tools.extend(entry['commands'])
        return dict(components=components,available=[x for x in tools if shutil.which(x)], packages=pathlib.Path('/etc/relay-packages').read_text().split(),
                    loopback_only=os.listdir('/proc/net') and pathlib.Path('/proc/net/dev').read_text().count(':')==1,
                    clean=not any(os.path.exists(p) for p in ['/mnt/c','/run/WSL','/run/docker.sock','/root/.codex','/home/agent','/etc/resolv.conf']))
    if op=='exec':
        return run(q['command'],max(0,int(q['seconds'])))
    if op=='put':
        p=checked(q['name'])
        p.parent.mkdir(exist_ok=True,parents=True)
        p.write_bytes(base64.b64decode(q['data'],validate=True))
        return {'ok':True}
    if op=='get':
        p=checked(q['name'])
        if not p.is_file() or p.stat().st_size>33554432: raise ValueError()
        return {'data':base64.b64encode(p.read_bytes()).decode()}
    if op=='list':
        files=[]
        for p in root.rglob('*'):
            if p.is_file() and not p.is_symlink():
                files.append([str(p.relative_to(root)),p.stat().st_size])
            if len(files)>2500: raise ValueError()
        return {'files':files}
    raise ValueError()

def record(event_id, event):
    report = '/tmp/relay-events-' + uuid.UUID(event_id).hex + '.jsonl'
    fd = os.open(report, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        data = (json.dumps(event, ensure_ascii=False) + '\n').encode()
        if os.fstat(fd).st_size >= 16777216 or len(data) > 63999 or os.write(fd, data) != len(data):
            raise ValueError('tool journal full')
    finally:
        os.close(fd)


def mcp(access, event_id):
    fields={'list_files':{},'read_file':{'path':'string'}}
    if access in ('write','exec'):fields['write_file']={'path':'string','text':'string'}
    if access=='exec':fields['run']={'command':'string','seconds':'integer'}
    for line in sys.stdin.buffer:
        req=json.loads(line)
        if 'id' not in req:continue
        method=req.get('method')
        response={'jsonrpc':'2.0','id':req['id']}
        if method=='initialize':
            result={'protocolVersion':req['params']['protocolVersion'],'capabilities':{'tools':{}},'serverInfo':{'name':'box','version':'1.0'}}
        elif method=='tools/list':
            result={'tools':[dict(name=k,description={'run':'Run a Linux command inside this task. Set seconds to 0 for unrestricted work or choose a timeout in seconds. The working directory is /work.','read_file':'Read a relative UTF-8 text file from the task.','write_file':'Write UTF-8 text to a relative path in this task.','list_files':'List relative files in the task.'}[k],inputSchema=dict(type='object',properties={a:{'type':b} for a,b in v.items()},required=list(v),additionalProperties=False)) for k,v in fields.items()]}
        elif method=='tools/call':
            event = None
            try:
                f = req['params']['name']
                a = req['params'].get('arguments', {})
                if f not in fields or set(a) != set(fields[f]):
                    raise ValueError()
                for name, kind in fields[f].items():
                    if type(a[name]) is not (str if kind == 'string' else int):
                        raise ValueError()
                if f == 'run' and not 0 <= a['seconds'] <= 604800:
                    raise ValueError()
                raw = json.dumps(a, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
                event = dict(tool=f, execution_id=uuid.uuid4().hex, state='started',
                             arguments_sha256=hashlib.sha256(raw).hexdigest())
                if f == 'run':
                    event['command'] = a['command'][:2000]
                record(event_id, event)
                if f == 'run':
                    r = run(a['command'], a['seconds'])
                    # Bound the encoded journal row, retaining the test summary
                    # whenever the full command output fits.
                    stdout = r['stdout']
                    if len(json.dumps(stdout, ensure_ascii=False).encode()) > 45000:
                        stdout = stdout[:7000]
                    event.update(code=r['code'], timeout=r['timeout'], stdout=stdout,
                                 truncated=r['truncated'] or len(stdout) < len(r['stdout']) or len(a['command']) > 2000)
                elif f == 'list_files':
                    r = dispatch({'op':'list'})['files'][:200]
                elif f == 'read_file':
                    with checked(a['path']).open('rb') as stream:
                        r = stream.read(65536).decode()
                else:
                    r = dispatch({'op':'put','name':a['path'],'data':base64.b64encode(a['text'].encode()).decode()})
                body = json.dumps(r, ensure_ascii=False)
                record(event_id, dict(event, state='finished', result_sha256=hashlib.sha256(body.encode()).hexdigest(),
                                      truncated=event.get('truncated', False) or len(body) > 65536))
                result = {'content':[{'type':'text','text':body[:65536]}]}
            except Exception:
                if event is not None:
                    record(event_id, dict(event, state='failed', uncertain=f in ('run', 'write_file')))
                result = {'isError':True,'content':[{'type':'text','text':'Rejected or failed in isolated workspace'}]}
        elif method=='ping':result={}
        else:
            response['error']={'code':-32601,'message':'unsupported'}
            print(json.dumps(response),flush=True)
            continue
        response['result']=result
        print(json.dumps(response,separators=(',',':')),flush=True)
def main():
    if len(sys.argv) == 4 and sys.argv[1] == 'mcp':
        mcp(sys.argv[2], sys.argv[3])
        return
    try:
        for line in sys.stdin.buffer:
            try:
                res = dispatch(json.loads(line))
            except Exception:
                res = {'error':'unsupported operation or file limit'}
            print(json.dumps(res, separators=(',', ':')), flush=True)
    finally:
        for client in (candidate, terminal):
            if client:
                client.close()


if __name__ == '__main__':
    main()
