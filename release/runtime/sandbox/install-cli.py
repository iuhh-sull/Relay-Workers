"""Populate an unpublished v2 image from the pinned official npm distribution."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import uuid


VERSION = '0.177.4'
TARGET = 'x86_64-unknown-linux-musl'
ARCHIVE = f'codex-{VERSION}-linux-x64.tgz'
URL = 'https://registry.npmjs.org/@openai/codex/-/' + ARCHIVE
# npm dist.integrity for @openai/codex@0.177.4-linux-x64.
INTEGRITY = 'DRvCCqRt4krDATyxcEYVHHniCshGkSlDOAyZXp0APe1y9F3ZFlDnNKZSnGVtQVUPhjR/h5t4GeT8jCp/kUnfFw=='
FILES = ('codex-resources/bwrap', 'codex-path/rg', 'codex-package.json',
         'bin/codex-code-mode-host', 'bin/codex')
PACKAGE_MANAGERS = frozenset(('python3-pip','python3-venv','nodejs','npm'))


def has_package_managers(image):
    inventory = image/'etc/relay-packages'
    packages = set()
    if inventory.is_file() and inventory.resolve()==inventory:
        packages.update(inventory.read_text().split())
    profile = image/'etc/relay-image.json'
    if profile.is_file() and profile.resolve()==profile:
        packages.update(json.loads(profile.read_text()).get('packages',[]))
    return PACKAGE_MANAGERS.issubset(packages)


# The fallback is from the same family, with an identical official config
# schema. Each candidate must still pass a local launch and feature check.
FALLBACKS = {'0.177.3': 'l6avzBA53njl5CfebGNa2PN/sYb7QrNMgb598P9SRgpGmemNGVrt3IeW8Ov4ZCsZdMzkoZvl897mBzR+RjzRmg=='}


def supported():
    return {VERSION: INTEGRITY, **FALLBACKS}


def filename(version):
    if version not in supported():
        raise ValueError('CLI version not verified')
    return f'codex-{version}-linux-x64.tgz'


def verify(path, version=VERSION):
    with path.open('rb') as data:
        actual = base64.b64encode(hashlib.file_digest(data, 'sha512').digest()).decode()
    if actual != supported().get(version):
        raise ValueError('官方 CLI 压缩包校验失败，当前镜像保持不变')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('unapproved CLI archive redirect')


def package(base, version=VERSION, offline=False):
    archive = filename(version)
    cached = base / archive
    if cached.is_symlink():
        raise ValueError('invalid CLI cache')
    if cached.is_file():
        verify(cached, version)
        return cached
    if offline:
        raise FileNotFoundError('missing CLI archive')
    with tempfile.TemporaryDirectory(dir=base) as staging:
        temp = Path(staging) / archive
        source = URL.removesuffix(ARCHIVE) + archive
        with urllib.request.build_opener(NoRedirect).open(source, timeout=90) as response, temp.open('xb') as data:
            if response.geturl()!=source:
                raise ValueError('unexpected CLI archive redirect')
            total = 0
            while block:=response.read(1024**2):
                total += len(block)
                if total > 512 * 1024**2:
                    raise ValueError('unexpected CLI archive size')
                data.write(block)
        verify(temp, version)
        os.replace(temp, cached)
    return cached


def install(image, archive, version=VERSION):
    filename(version)
    prefix = f'package/vendor/{TARGET}/'
    with tarfile.open(archive, 'r:gz') as source:
        for rel in FILES:
            item = source.getmember(prefix + rel)
            if not item.isfile():
                raise ValueError('CLI 文件类型不符')
            dest = image / 'usr/local' / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.resolve() != dest:
                raise ValueError('CLI 目标路径不是普通文件路径')
            with source.extractfile(item) as data, dest.open('xb') as out:
                shutil.copyfileobj(data, out)
            dest.chmod(0o644 if rel.endswith('.json') else 0o755)
    manifest = json.loads((image / 'usr/local/codex-package.json').read_text())
    if (manifest.get('entrypoint'), manifest.get('target'), manifest.get('version')) != (
            'bin/codex', TARGET, version):
        raise ValueError('CLI 清单与安装目标不符')


def check_image(image, version=VERSION, extra=()):
    """Exercise the production launch path with a fixed local check, never a model call."""
    check = """import os, socket, tempfile
assert os.getcwd() == '/work'
assert tempfile.gettempdir() == os.environ['HOME']
with tempfile.TemporaryDirectory() as d:
    assert d.startswith(os.environ['HOME'] + '/')
try:
    socket.socket()
except PermissionError:
    pass
else:
    raise RuntimeError('command socket is available')
"""
    filename(version)
    command = ('codex --version && codex-code-mode-host --help >/dev/null && '
               'codex -c features.multi_agent=true -c features.multi_agent_v2=false '
               '-c agents.max_concurrent_threads_per_session=2 -c agents.max_depth=1 '
               'features list | grep -E "^multi_agent[[:space:]].*true" >/dev/null && '
               'python3 -I -B -c ' + shlex.quote(check))
    if has_package_managers(image):
        command += (' && python3 -IB -m pip --version >/dev/null && python3 -IB -m venv --help >/dev/null'
                    ' && node --version >/dev/null && npm --version >/dev/null')
    if extra:
        command += ' && ' + ' && '.join(extra)
    probes = [{'op': 'info', 'check_pty': True}, {'op': 'exec', 'command': command, 'seconds': 90 if extra else 15}]
    args = ['/bin/bash', str(Path(__file__).with_name('launch.sh')),
            str(uuid.uuid4()), '120' if extra else '45', 'check', str(image)]
    reply = subprocess.run(args, input=''.join(json.dumps(p)+'\n' for p in probes),
                           text=True, stdout=subprocess.PIPE, timeout=135 if extra else 60, check=True)
    info, verify_cli = [json.loads(line) for line in reply.stdout.splitlines() if line.startswith('{')]
    needed = {'codex', 'codex-code-mode-host', 'python3'}
    if (info.get('loopback_only') is not True or info.get('clean') is not True or
            info.get('control_check') is not True or info.get('command_isolation') is not True or
            verify_cli.get('isolated') is not True or
            not needed.issubset(info.get('available', [])) or
            verify_cli.get('timeout') is not False or verify_cli.get('code') != 0 or
            version not in verify_cli.get('stdout', '').split()):
        raise RuntimeError('镜像终端、CLI 或命令隔离自检未通过，请检查 Landlock ABI 3 及 libseccomp2。当前镜像保持不变')


def candidate(base, image):
    real = image.resolve(strict=True)
    if (image != real or real.parent != base/'images' or
            not re.fullmatch(r'image\.[A-Za-z0-9]{8}', real.name)):
        raise ValueError('无效的候选镜像路径')
    for name in ('previous', 'current'):
        link = base / name
        if not link.is_symlink():
            if link.exists():
                raise ValueError('镜像链接位置已有文件或目录')
            continue
        original = link.resolve(strict=True)
        if original.parent != base/'images' or original == real:
            raise ValueError('不得改写已发布的镜像')
    return real


def namespace(base, name='default', create=False):
    if not isinstance(name,str) or not re.fullmatch('[a-z][a-z0-9_-]{0,31}', name):
        raise ValueError('invalid image name')
    if base.resolve(strict=True)!=base or (base/'images').is_symlink():
        raise ValueError('invalid image root')
    profile=base/'profiles'/name
    for item in [base/'profiles', profile, profile/'revisions']:
        if item.is_symlink() or item.exists() and not item.is_dir():
            raise ValueError('invalid image registry')
        if create:
            item.mkdir(mode=0o700,exist_ok=True)
    return (base if name=='default' else profile), profile/'revisions'


def remember(base, image, history):
    if (not image.is_dir() or image.resolve(strict=True)!=image or image.parent!=base/'images'
            or not re.fullmatch(r'image\.[a-zA-Z0-9_-]{1,64}',image.name)):
        raise ValueError('invalid image directory')
    link=history/image.name
    if link.is_symlink():
        if link.resolve(strict=True)!=image:
            raise ValueError('invalid image history')
    else:
        link.symlink_to(image)


def activate(base, image, name='default'):
    folder, history=namespace(base,name,create=True)
    current = folder / 'current'
    for entry in (current,folder/'previous'):
        if entry.exists() and not entry.is_symlink():
            raise ValueError('not an image link')
    remember(base,image,history)
    with tempfile.TemporaryDirectory(dir=base) as temp:
        pending = Path(temp) / 'pending'
        if current.is_symlink():
            previous = current.resolve(strict=True)
            remember(base,previous,history)
            pending.symlink_to(previous)
            os.replace(pending, folder / 'previous')
        pending.symlink_to(image)
        os.replace(pending, current)


def main():
    if len(sys.argv) != 2:
        raise SystemExit('请运行 SetupSandbox 创建新的候选镜像')
    base = Path.home() / '.local/share/relay-workers-v2'
    image = candidate(base, Path(sys.argv[1]))
    print('正在安装并核验官方 CLI', VERSION, flush=True)
    install(image, package(base))
    check_image(image)
    activate(base, image)
    print('已核对隔离环境、PTY、回环连接和官方 CLI', VERSION)


if __name__ == '__main__':
    main()
