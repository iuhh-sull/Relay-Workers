"""Fixed-function WSL renderer. No shell, host project mount, or scene scripts."""
from pathlib import Path
import contextlib
import fcntl
import hashlib
import json
import os
import re
import runpy
import selectors
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import time
import uuid
import zlib

HERE = Path(__file__).resolve().parent
BASE = Path.home() / '.local/share/relay-workers-v2'
DRIVERS = Path('/usr/lib/wsl')
MIB = 1024 ** 2
MAX_PNG = 32 * MIB
PNG = b'\x89PNG\r\n\x1a\n'
DEVICE = re.compile(r'[ A-Za-z0-9()._+/-]{1,100}')
GPU_FAILURES = {'gpu', 'gpu_error', 'vram', 'driver'}


class Refused(Exception):
    pass


def validate(q):
    limits = dict(memory_gib=(2, 256), cpu_percent=(0, 65536), vram_mib=(0, 1048576))
    required = {'op', 'mode', 'image', 'image_revision', 'backend', *limits}
    if q.get('op') == 'start':
        limits.update(frame=(1, 1048574), samples=(1, 512), width=(32, 4096), height=(32, 4096),
                      size=(12, 16 * 1024**3))
        required.update(limits)
        required.add('sha256')
        if not re.fullmatch('[a-f0-9]{64}', q.get('sha256', '')):
            raise Refused('scene')
    elif q.get('op') != 'probe':
        raise Refused('unavailable')
    if (set(q) != required or q['backend'] not in ('auto', 'optix', 'cuda') or q['mode'] not in ('cpu', 'gpu', 'hybrid') or
            any(type(q[k]) is not int or not lo <= q[k] <= hi for k, (lo, hi) in limits.items()) or
            q.get('width', 0) * q.get('height', 0) > 8388608):
        raise Refused('unavailable')
    if (not re.fullmatch('[a-z][a-z0-9_-]{0,31}', q['image']) or
            not re.fullmatch(r'(?:image\.[A-Za-z0-9_-]{1,64})?', q['image_revision'])):
        raise Refused('image')


def emit(**fields):
    print(json.dumps(fields, separators=(',', ':')), flush=True)


def ordinary(file, limit):
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or not 0 < st.st_size <= limit:
            raise Refused('output')
        data = stream.read(limit + 1)
        if len(data) != st.st_size:
            raise Refused('output')
        return data


def png(data, width, height):
    """Reject malformed output and strip Blender metadata, paths and text."""
    if not data.startswith(PNG):
        raise Refused('output')
    out = bytearray(PNG)
    cursor = 8
    pixels = zlib.decompressobj()
    remaining = height * (3 * width + 1)
    while cursor + 12 <= len(data):
        length, name = struct.unpack_from('>I4s', data, cursor)
        end = cursor + 12 + length
        if (end > len(data) or zlib.crc32(data[cursor+4:end-4]) != struct.unpack_from('>I', data, end-4)[0]
                or (name == b'IHDR') != (cursor == 8)):
            raise Refused('output')
        body = data[cursor+8:end-4]
        if name == b'IHDR':
            if body != struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0):
                raise Refused('output')
        elif name == b'IDAT':
            try:
                remaining -= len(pixels.decompress(body, remaining + 1))
            except zlib.error as err:
                raise Refused('output') from err
            if remaining < 0 or pixels.unused_data or pixels.unconsumed_tail:
                raise Refused('output')
        elif name == b'IEND':
            if remaining or not pixels.eof or length or end != len(data):
                raise Refused('output')
            out.extend(data[cursor:end])
            return bytes(out)
        elif not (name[0] & 32):
            raise Refused('output')
        else:
            cursor = end
            continue
        out.extend(data[cursor:end])
        cursor = end
    raise Refused('output')


def telemetry(selected=None):
    """WSL may lack some queries. Unknown utilization is not zero."""
    smi = DRIVERS / 'lib/nvidia-smi'
    try:
        result = subprocess.run([str(smi), '--query-gpu=uuid,name,memory.total,memory.used,memory.free,utilization.gpu',
                                 '--format=csv,noheader,nounits'], capture_output=True, timeout=2, check=True)
    except (OSError, subprocess.SubprocessError):
        return None, {}
    devices = []
    for row in result.stdout.decode('ascii', 'replace').splitlines():
        columns = [s.strip() for s in row.split(',')]
        if (len(columns) != 6 or not re.fullmatch('GPU-[a-fA-F0-9-]{36}', columns[0]) or
                not DEVICE.fullmatch(columns[1]) or (selected and selected != columns[0])):
            continue
        info = {'gpu_name': columns[1]}
        for k, val in zip(('vram_total_mib', 'vram_used_mib', 'vram_free_mib', 'utilization'), columns[2:]):
            if re.fullmatch('[0-9]{1,7}', val) and int(val) <= (100 if k == 'utilization' else 1048576):
                info[k] = int(val)
        devices.append((columns[0], info))
    return max(devices, key=lambda d: ('5080' in d[1]['gpu_name'], d[1].get('vram_free_mib', 0)),
               default=(selected, {}))


def memory_low(q, info):
    if q['op'] != 'start':
        return False
    # A conservative minimum for the render buffers. Actual scene consumption
    # is not knowable in advance. A sampled soft budget is checked during work.
    minimum = 128 + (q['width'] * q['height'] * 32 + MIB - 1) // MIB
    return bool((q['vram_mib'] and q['vram_mib'] < minimum) or info.get('vram_free_mib', minimum) < minimum)


def stage(q, folder, stream, update):
    remaining = q['size']
    if shutil.disk_usage(folder).free < remaining + 128 * MIB:
        raise Refused('disk')
    digest = hashlib.sha256()
    with (folder / 'scene.blend').open('xb') as f:
        while remaining:
            block = stream.read(min(2 * MIB, remaining))
            if not block or (remaining == q['size'] and not block.startswith(
                    (b'BLENDER', b'\x1f\x8b', b'\x28\xb5\x2f\xfd'))):
                raise Refused('scene')
            f.write(block)
            digest.update(block)
            remaining -= len(block)
            update(20 - remaining * 20 // q['size'])
    if digest.hexdigest() != q['sha256']:
        raise Refused('scene')


def driver_flags(image):
    """Use exactly the WSL bindings available to an opted-in workspace."""
    try:
        result = subprocess.run(['/bin/bash', '--noprofile', '--norc', '-p', str(HERE / 'gpu-runtime.sh'), str(image)],
                                capture_output=True, timeout=8, check=True, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
        args = result.stdout.decode('ascii').rstrip('\0').split('\0')
    except (OSError, UnicodeDecodeError, subprocess.SubprocessError):
        return []
    return args if args[:3] == ['--dev-bind', '/dev/dxg', '/dev/dxg'] else []


def command(q, image, folder, output, executable, unit, gpu, bindings=()):
    limit = 20 if q['op'] == 'probe' else 3600
    args = ['/usr/bin/systemd-run', '--user', '--quiet', '--pipe', '--wait', '--collect', '--unit=' + unit,
            '-p', 'RuntimeMaxSec=' + str(limit), '-p', 'MemoryMax=' + str(q['memory_gib'] * 1024) + 'M',
            '-p', 'MemorySwapMax=0', '-p', 'TasksMax=512', '-p', 'LimitCORE=0', '-p', 'LimitFSIZE=67108864',
            '-p', 'TimeoutStopSec=3s', '-p', 'KillMode=control-group']
    if q['cpu_percent']:
        args.extend(['-p', 'CPUQuota=' + str(q['cpu_percent']) + '%'])
    args.extend(['/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--new-session', '--die-with-parent',
                 '--disable-userns', '--cap-drop', 'ALL', '--ro-bind', str(image), '/', '--proc', '/proc',
                 '--dev', '/dev', '--size', str(min(2048, q['memory_gib'] * 128) * MIB), '--tmpfs', '/tmp',
                 '--ro-bind', str(HERE / 'render-cycles.py'), '/tmp/render-cycles.py',
                 '--ro-bind', str(folder), '/work', '--bind', str(output), '/work/output',
                 '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp',
                 '--setenv', 'LC_ALL', 'C', '--setenv', 'PATH', '/usr/bin:/bin',
                 '--setenv', 'SYCL_CONFIG_FILE_NAME', '/dev/null', '--chdir', '/work'])
    if q['mode'] != 'cpu':
        if not bindings:
            raise Refused('driver')
        args.extend([*bindings, '--setenv', 'LD_LIBRARY_PATH', '/usr/lib/wsl/lib'])
        if gpu:
            args.extend(['--setenv', 'CUDA_VISIBLE_DEVICES', gpu])
    config = {k: q[k] for k in ('op', 'mode', 'backend', 'frame', 'samples', 'width', 'height') if k in q}
    args.extend([executable, '--background', '--factory-startup', '--disable-autoexec',
                 '--python-exit-code', '97', '--python', '/tmp/render-cycles.py', '--',
                 json.dumps(config, separators=(',', ':'))])
    return args


def status(output):
    try:
        data = json.loads(ordinary(output / 'status.json', 1024))
    except FileNotFoundError:
        return {}
    if data.get('error') in ('gpu', 'scene', 'blender', 'render'):
        raise Refused(data['error'])
    if data.get('stage') == 'device':
        return data
    if (data.get('stage') not in ('render', 'scene', 'done') or
            data.get('engine') not in ('CPU', 'CUDA', 'OPTIX') or
            not DEVICE.fullmatch(data.get('device', ''))):
        raise Refused('output')
    return data


def event_fields(mode, state, info, fallback):
    event = {'mode': mode}
    if fallback:
        event['fallback'] = fallback
    if info:
        event['telemetry'] = info
    if state.get('engine'):
        event.update(engine=state['engine'], device=state['device'])
    return event


def supervise(q, args, unit, output, gpu, initial, fallback, pipe):
    target = q['mode'] != 'cpu'
    used = initial.get('vram_used_mib')
    deadline = time.monotonic() + (25 if q['op'] == 'probe' else 3605)
    info = initial
    process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        with selectors.DefaultSelector() as poll:
            poll.register(process.stdout, selectors.EVENT_READ)
            if pipe is sys.stdin.buffer:
                poll.register(pipe, selectors.EVENT_READ)
            last = 0
            progress = 22
            memory_error = False
            tail = b''
            while process.poll() is None:
                for key, _ in poll.select(0.3):
                    if key.fileobj is pipe:
                        raise InterruptedError()
                    part = os.read(key.fd, 16384)
                    if not part:
                        poll.unregister(key.fd)
                    log = tail + part
                    tail = log[-96:]
                    memory_error |= bool(re.search(rb'out of (?:GPU |device )?memory|CUDA_ERROR_OUT_OF_MEMORY', log, re.I))
                    for done, total in re.findall(rb'\b(?:[Ss]ample|[Rr]endering)\s+(\d{1,7})/(\d{1,7})', log):
                        progress = min(98, max(progress, 25 + 73 * int(done) // max(1, int(total))))
                now = time.monotonic()
                if now > deadline:
                    raise Refused('timeout')
                if now - last < 2:
                    continue
                state = status(output)
                if last and target:
                    _, fresh = telemetry(gpu)
                    if fresh:
                        info = fresh
                    if (used is not None and q['vram_mib'] and
                            info.get('vram_used_mib', 0) - used > q['vram_mib']):
                        raise Refused('vram')
                last = now
                emit(progress=progress, **event_fields(q['mode'], state, info, fallback))
            state = status(output)
            if process.returncode or state.get('stage') != 'done':
                if state.get('stage') == 'scene':
                    raise Refused('scene')
                if target:
                    raise Refused('vram' if memory_error else 'gpu_error')
                raise Refused('blender' if not state else 'render')
            if target != (state['engine'] != 'CPU'):
                raise Refused('gpu_error' if target else 'output')
            return event_fields(q['mode'], state, info, fallback)
    finally:
        if process.poll() is None:
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                subprocess.run(['/usr/bin/systemctl', '--user', 'stop', unit + '.service'],
                               capture_output=True, timeout=5)
            process.kill()
            process.wait()
        process.stdout.close()


def run(q, stream, root=BASE):
    validate(q)
    if os.geteuid() == 0:
        raise Refused('wsl')
    try:
        image = runpy.run_path(str(HERE / 'images.py'))['resolve'](root, q['image'], q['image_revision'])
    except (Exception, SystemExit) as err:
        raise Refused('image') from err
    executable = next((s for s in ('/usr/local/lib/relay-blender/blender', '/opt/blender/blender', '/usr/bin/blender')
                       if os.access(image / s[1:], os.X_OK)), None)
    if not executable:
        raise Refused('blender')
    gpu, info, fallback, bindings = None, {}, None, []
    if q['mode'] != 'cpu':
        bindings = driver_flags(image)
        if not bindings:
            fallback = 'driver'
        else:
            gpu, info = telemetry()
            if memory_low(q, info):
                fallback = 'vram'
    # Serialize dedicated GPU renders across desk and MCP processes in this
    # distribution. Direct CLI device access has its own opt-in and budget.
    with contextlib.ExitStack() as stack:
        if q['mode'] != 'cpu' and not fallback:
            fd = os.open(root / '.render.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            stack.callback(os.close, fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as err:
                raise Refused('busy') from err
        work = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='render.', dir=root)))
        folder = work / 'input'
        folder.mkdir()
        (folder / 'output').mkdir()
        if q['op'] == 'start':
            last = -1

            def update(value):
                nonlocal last
                if value > last:
                    emit(progress=value)
                    last = value
            stage(q, folder, stream, update)
        for attempt in (0, 1):
            mode = 'cpu' if fallback else q['mode']
            options = dict(q, mode=mode)
            unit = 'relay-render-' + uuid.uuid4().hex
            out = work / ('output' + str(attempt))
            out.mkdir()
            args = command(options, image, folder, out, executable, unit, gpu, bindings)
            try:
                report = supervise(options, args, unit, out, gpu, info, fallback, stream)
                data = b'' if q['op'] == 'probe' else png(ordinary(out / 'frame.png', MAX_PNG), q['width'], q['height'])
                return report, data
            except Refused as err:
                if attempt or mode == 'cpu' or str(err) not in GPU_FAILURES:
                    raise
                fallback = str(err)
                emit(progress=21, mode='cpu', fallback=fallback, telemetry=info)
    raise Refused('render')


def stop(_sig, _frame):
    raise InterruptedError()


if __name__ == '__main__':
    os.umask(0o077)
    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, stop)
    try:
        request = json.loads(sys.stdin.buffer.readline(2048))
        result, png_data = run(request, sys.stdin.buffer)
        emit(done=True, bytes=len(png_data), sha256=hashlib.sha256(png_data).hexdigest(), **result)
        sys.stdout.buffer.write(png_data)
        sys.stdout.buffer.flush()
    except Refused as error:
        emit(done=True, error=str(error))
    except (InterruptedError, BrokenPipeError):
        sys.exit(1)
    except OSError as error:
        emit(done=True, error='disk' if error.errno == 28 else 'wsl')
    except Exception:
        emit(done=True, error='render')
