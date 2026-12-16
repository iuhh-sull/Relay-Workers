"""One local, detached validation with a real deadline. No daemon or restarts."""
import argparse
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

root = Path(__file__).resolve().parents[2]
reports = root / 'development/acceptance'
parser = argparse.ArgumentParser()
parser.add_argument('action', choices=['start', 'status'])
parser.add_argument('--smoke', action='store_true')
args = parser.parse_args()
name = 'smoke' if args.smoke else 'soak'
meta = reports / (name + '-run.json')
lock = reports / (name + '-run.lock')
now = lambda: datetime.now(timezone.utc)


def write(path, data):
    temp = path.with_name(path.name + f'.{os.getpid()}.tmp')
    with temp.open('x', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write('\n')
        f.flush()
        os.fsync(f)
    temp.replace(path)


def sample(path):
    if not path.is_file():
        return {}
    data = path.read_bytes().split(b'\n')[:-1]
    return json.loads(data[-1]) if data else {}


def status():
    if not meta.is_file():
        print('还没有独立运行记录')
        return 1
    item = json.loads(meta.read_text())
    with lock.open('rb') as f:
        try:
            fcntl.flock(f, fcntl.LOCK_SH | fcntl.LOCK_NB)
            busy = False
        except BlockingIOError:
            busy = True
    trace = reports / Path(item['trace']).name
    last = sample(trace)
    valid = item['state'] == 'pass' and item.get('exit') == 0 and last.get('phase') == 'pass'
    if valid:
        valid = item['sha256'] == hashlib.sha256(trace.read_bytes()).hexdigest()
    state = 'pass' if valid else ('running' if busy else 'incomplete')
    print(json.dumps(dict(item, status=state, locked=busy, latest=last), ensure_ascii=False, indent=2))
    return 0 if valid else 2 if busy else 1


def run(handle, start, key, log, node):
    os.setsid()
    os.chdir(root)
    with open(os.devnull, 'rb') as null:
        os.dup2(null.fileno(), 0)
    os.dup2(log.fileno(), 1)
    os.dup2(log.fileno(), 2)
    budget = 20 if args.smoke else 8 * 3600 + 120
    deadline = time.monotonic() + budget
    trace = reports / f'{name}-{key}.jsonl'
    record = dict(state='starting', supervisor=os.getpid(), sid=os.getsid(0),
                  start=start.isoformat(), deadline=(start+timedelta(seconds=budget)).isoformat(),
                  trace=trace.name, log=Path(log.name).name, smoke=args.smoke)
    write(meta, record)
    command = [node, 'test/qa/soak.mjs', *(['--smoke'] if args.smoke else []), key]
    env = dict(PATH=os.environ['PATH'], HOME=str(root), TMPDIR=str(root / 'test/qa'))
    try:
        child = subprocess.Popen(command, env=env, pass_fds=(handle.fileno(),))
        record.update(state='running', pid=child.pid)
        write(meta, record)
        try:
            code = child.wait(timeout=max(0, deadline-time.monotonic()))
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
            code = 124
        last = sample(trace)
        passed = code == 0 and last.get('phase') == 'pass' and last.get('quickCheck') == 'ok'
        record.update(state='pass' if passed else 'failed', exit=code,
                      sha256=hashlib.sha256(trace.read_bytes()).hexdigest() if trace.exists() else None)
    except Exception as exc:
        if 'child' in locals() and child.poll() is None:
            child.kill()
            child.wait()
        record.update(state='failed', exit=1, error=type(exc).__name__)
    record['end'] = now().isoformat()
    print(json.dumps(record), flush=True)
    write(reports / f'{name}-{key}.result.json', record)
    write(meta, record)
    return 0 if record['state'] == 'pass' else 1


def start_once():
    node = shutil.which('node')
    if not node:
        raise SystemExit('缺少 Node')
    os.umask(0o077)
    handle = lock.open('a+b')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print('已有独立验证在运行，未重复启动')
        return 2
    start = now()
    key = start.strftime('%Y-%m-%dT%H-%M-%S-') + f'{start.microsecond // 1000:03}Z'
    log = (root / 'development/tests' / f'{name}-{key}.log').open('x')
    pid = os.fork()
    if pid:
        print(f'{name} {key} supervisor={pid}  status={meta}')
        return 0
    return run(handle, start, key, log, node)


if __name__ == '__main__':
    sys.exit(status() if args.action == 'status' else start_once())
