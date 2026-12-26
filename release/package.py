"""Build and verify the public release archive."""
from pathlib import Path, PurePosixPath
from hashlib import sha256
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import json
import argparse
import tempfile
import re
import posixpath
from urllib.parse import unquote

root = Path(__file__).resolve().parents[1]
dist = root / 'dist'
version = json.loads((root / 'package.json').read_text(encoding='utf-8'))['version']
plugin = dist / 'relay-workers'
windows = root / 'release/windows'


def digest(data):
    return sha256(data).hexdigest()


def verified(folder, manifest):
    contents = {}
    seen = set()
    if manifest.resolve() != manifest or not manifest.is_file():
        raise ValueError('校验清单不是普通文件')
    for line in manifest.read_text(encoding='utf-8').splitlines():
        expected, name = line.split('  ', 1)
        name = name.removeprefix('./')
        relative = PurePosixPath(name)
        if (not name or relative.is_absolute() or '..' in relative.parts or str(relative) != name
                or '\\' in name or ':' in name or name.casefold() in seen):
            raise ValueError('清单路径重复或无效 ' + name)
        seen.add(name.casefold())
        path = folder / name
        if path.resolve() != path or not path.is_relative_to(folder) or not path.is_file():
            raise ValueError(name)
        data = path.read_bytes()
        if digest(data) != expected:
            raise ValueError('文件已变化 ' + name)
        contents[name] = data
    return contents


def validate_runtime(current):
    required = {
        '.codex-plugin/plugin.json', '.mcp.json', 'THIRD-PARTY.txt', 'modules.json',
        'server.mjs', 'client.mjs', 'profiles.json', 'open.ps1', 'vault.ps1',
        'skills/relay-workers/SKILL.md', 'skills/relay-workers/agents/openai.yaml',
        'skills/relay-workers/references/workspace-cli.md', 'skills/relay-workers/references/advanced-policy.md',
        'skills/relay-workers/references/full-profile.md',
        'panel/app.js', 'panel/index.html', 'panel/style.css', 'panel/terminal.css',
        'panel/terminal.js', 'panel/fit.js', 'sandbox/bridge.py', 'sandbox/registry.py', 'sandbox/client.py',
        'sandbox/command.py', 'sandbox/components.py', 'sandbox/install-cli.py',
        'sandbox/images.py', 'sandbox/images-packages.py', 'sandbox/render.py', 'sandbox/render-cycles.py', 'sandbox/gpu-runtime.sh',
        'sandbox/launch.sh', 'sandbox/setup.sh',
    }
    if set(current) != required or not all(current.values()):
        raise ValueError('插件文件清单与发行布局不符，请核对并重新构建')
    if json.loads(current['profiles.json'])['providers'] != {}:
        raise ValueError('通用版不预置模型站点，请核对发行模板')
    registration = json.loads(current['.codex-plugin/plugin.json'])
    if (registration['version'] != version or registration['name'] != 'relay-workers'
            or registration['mcpServers'] != './.mcp.json'):
        raise ValueError('错误的插件版本或注册入口')
    servers = json.loads(current['.mcp.json'])['mcpServers']
    entry = servers.get('relay-workers-v2', {})
    if (len(servers) != 1 or entry.get('command') != 'node'
            or entry.get('args') != ['server.mjs'] or entry.get('cwd') != '.'):
        raise ValueError('MCP 注册或启动入口错误')
    if b"'CodexWorkerVaultV2'" not in current['vault.ps1']:
        raise ValueError('存储未隔离')
    if entry.get('tool_timeout_sec') != 150:
        raise ValueError('慢请求等待配置与客户端不匹配')
    layout = json.loads(current['modules.json'])
    if (layout['schema'] != 1 or layout['core'] != registration['version']
            or layout['nodeMin'] != 24 or set(layout['modules']) != {'panel','client'}):
        raise ValueError('模块版本或依赖不完整')
    for name, module in layout['modules'].items():
        protocol = layout['protocols'][name]
        if (type(protocol) is not int or protocol < 1 or module['protocol'] != protocol
                or module['requiresCore'] != layout['core']):
            raise ValueError('模块协议或核心版本不匹配 ' + name)


def sums(contents):
    return ''.join(f'{digest(data)}  {name}\n' for name,data in sorted(contents.items())).encode()


def archive_links(name, data):
    # The repository links to source files. In the ZIP, link to their built equivalents.
    directory = posixpath.dirname(name)
    targets = {
        'frontend/app.ts': 'plugins/relay-workers/panel/app.js',
        'frontend/index.html': 'plugins/relay-workers/panel/index.html',
        'release/clients/index.mjs': 'plugins/relay-workers/client.mjs',
        f'https://github.com/iuhh-sull/Relay-Workers/releases/download/v{version}/SHA256SUMS': 'SHA256SUMS',
        f'https://github.com/iuhh-sull/Relay-Workers/releases/tag/v{version}': 'plugins/relay-workers/THIRD-PARTY.txt',
    }

    def resolve(match):
        ref, sep, anchor = match[1].partition('#')
        if not ref:
            return match[0]
        src = ref if '://' in ref else posixpath.normpath(posixpath.join('release', directory, ref))
        target = targets.get(src)
        if not target:
            for prefix, dest in [('release/windows/', ''), ('release/runtime/', 'plugins/relay-workers/'),
                                 ('src/config/', ''), ('plugins/relay-workers/', 'plugins/relay-workers/')]:
                if src.startswith(prefix):
                    target = dest + src[len(prefix):]
                    break
        return '](' + posixpath.relpath(target, directory or '.') + sep + anchor + ')' if target else match[0]

    return re.sub(r'\]\(([^)\n]+)\)', resolve, data.decode('utf8')).encode('utf8')


def validate_docs(data):
    forbidden = {'本地演练.cmd', 'Try-Demo.ps1', 'DEMO.md', 'demo.mjs'}
    if any(PurePosixPath(p).name in forbidden for p in data):
        raise ValueError('正式包内发现试用入口')
    links = 0
    for name, blob in data.items():
        if not name.endswith('.md'):
            continue
        for ref in re.findall(r'\]\(([^)\n]+)\)', blob.decode('utf8')):
            if ref.startswith(('https://', 'http://', '#')):
                continue
            rel = unquote(ref.split('#')[0])
            target = posixpath.normpath(posixpath.join(posixpath.dirname(name), rel))
            if target not in data and target != 'SHA256SUMS':
                raise ValueError(f'{name} 中的相对链接缺少目标 {ref}')
            links += 1
    print('文档相对链接已检查', links)


def archive(stage, name, contents):
    data = dict(contents, SHA256SUMS=sums(contents))
    target = stage / (name + '.zip')
    with ZipFile(target, 'x') as package:
        for path, blob in sorted(data.items()):
            entry = ZipInfo(name + '/' + path, (2026, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = (0o100755 if path.endswith('.sh') else 0o100644) << 16
            package.writestr(entry, blob, compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(target) as package:
        if package.testzip() or len(package.namelist()) != len(data):
            raise ValueError('压缩包不完整')
        for path, blob in data.items():
            if package.read(name + '/' + path) != blob:
                raise ValueError(path)
    print(name, len(contents), digest(target.read_bytes()))
    return target


def main():
    parser = argparse.ArgumentParser()
    parser.parse_args()
    product = 'Relay-Workers-' + version
    current = verified(plugin, plugin / 'SHA256SUMS')
    validate_runtime(current)
    if set(current) != {p.relative_to(plugin).as_posix() for p in plugin.rglob('*') if p.is_file()} - {'SHA256SUMS'}:
        raise ValueError('发现未登记的插件文件')
    current['SHA256SUMS'] = (plugin / 'SHA256SUMS').read_bytes()
    data = {'plugins/relay-workers/' + path: blob for path,blob in current.items()}
    data['LICENSE'] = (root / 'LICENSE').read_bytes()
    data['.agents/plugins/marketplace.json'] = (windows / 'marketplace.json').read_bytes()
    for name in ('manage.ps1','relay.mjs','relay.cmd','Install-Relay.ps1','一键安装.cmd','Switch-RelayVersion.ps1','一键升级.cmd','一键回退.cmd','Open-Workbench.ps1','打开子代理工作台.cmd','Maintain-Module.ps1','module-manager.mjs'):
        data[name] = (windows / name).read_bytes()
    # Keep the installed-plugin shortcut and the extracted-copy shortcut in sync.
    launcher = data['打开子代理工作台.cmd']
    entry = b'Open-Workbench.ps1" %*'
    if launcher.count(entry) != 1:
        raise ValueError('请检查工作台启动参数和本目录启动入口')
    data['启动本目录新版.cmd'] = launcher.replace(entry, b'Open-Workbench.ps1" -Local %*')
    for name in ('README','TROUBLESHOOTING','MIGRATION','MAGPIE','LOCAL-GATEWAY','EXTENSIONS','ARCHITECTURE','SCHEDULING','MEMORY','MAINTENANCE','SANDBOX','IMAGES','RENDER','COMPUTE'):
        data[name+'.md'] = (root / 'release' / (name+'.md')).read_bytes()
    for name in ('README.md','policy.example.json'):
        data['clients/'+name] = (root / 'release/clients' / name).read_bytes()
    for name in ('使用手册.md','功能说明.md'):
        data['docs/'+name] = (root / 'release/docs' / name).read_bytes()
    data['COMPATIBILITY.md'] = (root / 'src/config/COMPATIBILITY.md').read_bytes()
    for name in ('codex-0.177.4.json','CODEX-LICENSE.txt'):
        data[name] = (root / 'src/config' / name).read_bytes()
    for name in data:
        if name.endswith('.md') and (root / 'release' / name).is_file():
            data[name] = archive_links(name, data[name])
    validate_docs(data)
    with tempfile.TemporaryDirectory(dir=dist) as stage:
        files = [archive(Path(stage), product, data)]
        check = Path(stage) / 'SHA256SUMS'
        check.write_bytes(sums({f.name:f.read_bytes() for f in files}))
        sidecar = Path(stage) / (product + ".zip.sha256")
        sidecar.write_bytes(check.read_bytes())
        for f in [*files, check, sidecar]:
            f.replace(dist / f.name)


if __name__ == '__main__':
    main()
