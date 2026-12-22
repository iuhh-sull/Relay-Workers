"""WSL tool-image catalog. Only invoked by the local workbench, outside jobs."""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import uuid

runtime = Path(__file__).resolve().parent
tools = runpy.run_path(str(runtime/'images-packages.py'))
installer = tools['installer']
ImageError = tools['ImageError']
NAME = r'[a-z][a-z0-9_-]{0,31}'
REVISION = r'image\.[a-zA-Z0-9_-]{1,64}'
VERSION = r'\d{1,4}\.\d{1,4}\.\d{1,4}'
BLENDER = tools['BLENDER']
WHEELS = tools['WHEELS']
CLI = installer['VERSION']


def image_link(base, link):
    if not link.is_symlink():
        raise ImageError('missing')
    image = link.resolve(strict=True)
    if image.parent != base/'images' or not image.is_dir() or not re.fullmatch(REVISION, image.name):
        raise ImageError('path')
    return image


def resolve(base: Path, name: str, revision: str = '') -> Path:
    """Resolve a name or a revision previously activated under the same name."""
    folder, history = installer['namespace'](base, name)
    current = image_link(base, folder/'current')
    if not revision or revision == 'current' or current.name == revision:
        return current
    if not re.fullmatch(REVISION, revision):
        raise ImageError('revision')
    image = image_link(base, history/revision)
    if image.name != revision:
        raise ImageError('revision')
    return image


def read_json(path, optional=False):
    if optional and not path.exists():
        return {}
    if path.resolve(strict=True) != path or not path.is_file() or path.stat().st_size > 1024**2:
        raise ImageError('path')
    return json.loads(path.read_text())


def cli_version(image):
    manifest = read_json(image/'usr/local/codex-package.json')
    version = manifest['version']
    if (version not in installer['supported']() or manifest.get('entrypoint')!='bin/codex'
            or manifest.get('target')!=installer['TARGET']):
        raise ImageError('cli')
    return version


def read_metadata(image):
    return read_json(image/'etc/relay-image.json', optional=True)


def profile(base, name):
    folder, _ = installer['namespace'](base, name)
    link = folder/'current'
    if not link.is_symlink() and not link.exists():
        return None
    image = image_link(base, link)
    metadata = read_metadata(image)
    # Keep additions separate for refresh/build. The complete declared
    # inventory lets ensure reuse base and legacy component installations.
    installed = set(metadata.get('packages', []))
    inventory = image/'etc/relay-packages'
    if inventory.is_file() and inventory.resolve()==inventory:
        installed.update(inventory.read_text().split())
    for component in read_json(image/'etc/relay-components.json', optional=True).values():
        installed.update(component.get('packages', []))
    # An older working CLI image can lack the mount points for WSL GPU
    # drivers. Report image layout separately from actual device detection.
    mounts = [image/'usr/lib/wsl'/folder for folder in ('lib','drivers')]
    item = dict(name=name, revision=image.name, cli=cli_version(image),
                gpu_mounts=all(folder.is_dir() and folder.resolve()==folder for folder in mounts),
                packages=metadata.get('packages',[]), wheels=metadata.get('wheels',[]),
                installed_packages=sorted(p for p in installed if re.fullmatch(tools['PACKAGE'], p)),
                pypi=metadata.get('pypi',[]), package_managers=installer['PACKAGE_MANAGERS'].issubset(installed))
    if isinstance(metadata.get('source'), str) and re.fullmatch(REVISION, metadata['source']):
        item['source_revision'] = metadata['source']
    if metadata.get('blender'):
        item['blender'] = metadata['blender']
    if (folder/'previous').is_symlink():
        item['previous'] = image_link(base, folder/'previous').name
    return item


def catalog(base):
    result = dict(available=False, items=[], versions=list(installer['supported']()),
                  recommended_cli=CLI, recommended_blender=BLENDER,
                  wheels={k:v[0] for k,v in WHEELS.items()},
                  cached_cli=[], cached_wheels=[], cached_blender=[], cache_bytes=0)
    if not base.exists():
        return result
    default = profile(base, 'default')
    if not default:
        return result
    result.update(available=True, items=[default])
    profiles = base/'profiles'
    if profiles.exists():
        for child in sorted(profiles.iterdir()):
            if child.name=='default' or not re.fullmatch(NAME, child.name):
                continue
            item = profile(base, child.name)
            if item:
                result['items'].append(item)
    for key in result['versions']:
        archive = base/installer['filename'](key)
        if archive.is_file() and not archive.is_symlink():
            result['cached_cli'].append(key)
            result['cache_bytes'] += archive.stat().st_size
    cache = base/'archives'
    if cache.is_dir() and not cache.is_symlink():
        for entry in cache.iterdir():
            if (not entry.is_symlink() and entry.is_file()
                    and entry.name.endswith(('.deb','.whl','.tar.xz'))):
                result['cache_bytes'] += entry.stat().st_size
                if entry.name == tools['BLENDER_ARCHIVE']:
                    result['cached_blender'].append(BLENDER)
                for key in WHEELS:
                    if entry.name == tools['wheel_name'](key):
                        result['cached_wheels'].append(key)
    return result


def updates():
    # Metadata is informational. Never execute unverified newer releases,
    # download arbitrary URLs, or send local configuration to these endpoints.
    info = dict(recommended_cli=CLI, recommended_blender=BLENDER)
    try:
        with tools['fetch']('https://registry.npmjs.org/%40openai%2Fcodex/latest', timeout=8) as response:
            version = json.loads(response.read(1024**2))['version']
            if isinstance(version,str) and re.fullmatch(VERSION,version):
                info['latest_cli'] = version
    except Exception:
        pass
    try:
        with tools['fetch'](tools['BLENDER_URL'], timeout=8) as response:
            index = response.read(1024**2).decode('utf-8')
            versions = re.findall(r'href="blender-(5\.3\.\d{1,4})\.sha256"', index)
            if versions:
                info['latest_blender'] = max(versions, key=lambda v:int(v.split('.')[-1]))
    except Exception:
        pass
    return info


def optional_list(q, field, valid, limit):
    items = q.get(field, [])
    if (not isinstance(items, list) or len(items)>limit or
            any(not isinstance(s,str) or not valid(s) for s in items) or
            len(items)!=len(set(items))):
        raise ImageError('arguments')
    return items


def validate(q):
    if not isinstance(q,dict):
        raise ImageError('arguments')
    op = q.get('op')
    if op in ('list','check') and len(q)==1:
        return
    if op == 'resolve' and set(q)=={'op','pypi'}:
        if not optional_list(q,'pypi',lambda s:re.fullmatch(tools['PYPI_SPEC'],s),16):
            raise ImageError('pypi')
        return
    fields={'op','name','operation_id','expected_revision','confirmed'}
    if op == 'build':
        fields.update(('from','from_revision','packages','cli','wheels','pypi','offline','refresh_packages'))
        if (q.get('cli',CLI) not in installer['supported']()
                or type(q.get('offline',False)) is not bool
                or type(q.get('refresh_packages',False)) is not bool
                or not re.fullmatch(NAME, q.get('from','default'))
                or 'from_revision' in q and not re.fullmatch(REVISION, q['from_revision'])):
            raise ImageError('arguments')
        optional_list(q,'packages',lambda n:re.fullmatch(tools['PACKAGE'],n),32)
        optional_list(q,'wheels',WHEELS.__contains__,len(WHEELS))
        optional_list(q,'pypi',lambda s:re.fullmatch(tools['PYPI_LOCK'],s),16)
    elif op!='rollback':
        raise ImageError('arguments')
    if (set(q)-fields or q.get('confirmed') is not True
            or not re.fullmatch(NAME, q['name'])
            or q['expected_revision']!='' and not re.fullmatch(REVISION, q['expected_revision'])
            or str(uuid.UUID(q['operation_id']))!=q['operation_id']):
        raise ImageError('arguments')


def probe(image):
    metadata=read_metadata(image)
    extra=tools['probe_commands'](metadata)
    components=read_json(image/'etc/relay-components.json',optional=True)
    for entry in components.values():
        for command in entry['commands']:
            if not re.fullmatch(r'[a-z0-9][a-zA-Z0-9.+_-]{0,62}',command):
                raise ImageError('package')
            extra.append("command -v "+command+" >/dev/null")
    installer['check_image'](image,cli_version(image),extra)


def prepare(base, source, dst, q):
    # All writes go to an unpublished copy. Every probe runs within the same
    # bwrap/WSL command restrictions as the actual task.
    metadata = read_metadata(source)
    version = cli_version(source)
    selected = q.get('cli',version)
    offline = q.get('offline',False)
    requested = q.get('packages',[])
    wheels = sorted(set(metadata.get('wheels',[])) | set(q.get('wheels',[])))
    locks = sorted(set(metadata.get('pypi',[])) | set(q.get('pypi',[])))
    wheel_names = {tools['canonical_name'](module) for module in wheels}
    for lock in locks:
        match = re.fullmatch(tools['PYPI_LOCK'],lock)
        if not match or len(locks)>32:
            raise ImageError('pypi')
        module = tools['canonical_name'](match[1])
        if module in wheel_names:
            raise ImageError('conflict')
        wheel_names.add(module)
    additions = sorted(set(metadata.get('packages',[])) | set(requested))
    if len(additions)>128:
        raise ImageError('package')
    apt = set(additions if q.get('refresh_packages') else requested)
    if 'blender-official' in apt:
        apt.remove('blender-official')
        apt.update(tools['BLENDER_LIBS'])
    if q.get('refresh_packages'):
        inventory = source/'etc/relay-packages'
        if inventory.is_file() and inventory.resolve()==inventory:
            apt.update(inventory.read_text().split())
        for component in read_json(source/'etc/relay-components.json',optional=True).values():
            apt.update(component['packages'])
    tools['run'](['cp','-a','--reflink=auto',str(source)+'/.',str(dst)])
    for folder in ('run','usr/lib/wsl/lib','usr/lib/wsl/drivers','etc','usr/local/bin'):
        tools['checked_directory'](dst/folder)
    try:
        tool_versions = tools['install_ubuntu'](base,dst,sorted(apt),offline)
    except subprocess.SubprocessError:
        raise ImageError('ubuntu') from None
    installer['image_ca_bundle'](dst)
    if version != selected:
        archive = installer['package'](base, selected, offline)
        for rel in installer['FILES']:
            path = dst/'usr/local'/rel
            if path.resolve()!=path or not path.is_file():
                raise ImageError('path')
            path.unlink()
        installer['install'](dst,archive,selected)
    for module in wheels:
        if module not in metadata.get('wheels',[]):
            tools['install_wheel'](base,dst,module,offline)
    for lock in locks:
        if lock not in metadata.get('pypi',[]):
            tools['install_pypi'](base,dst,lock,offline)
    if 'blender-official' in additions and metadata.get('blender')!=BLENDER:
        tools['install_blender'](base,dst,offline)
        metadata['blender']=BLENDER
    metadata.update(source=source.name, packages=additions, wheels=wheels, pypi=locks)
    if tool_versions:
        metadata['archives']=tool_versions
    path=dst/'etc/relay-image.json'
    if path.is_symlink():
        raise ImageError('path')
    path.write_text(json.dumps(metadata,sort_keys=True))


def change(base, q):
    name=q['name']
    # Persist one receipt before starting. A second process or a disconnected
    # desk never repeats a paid download or toggles rollback twice.
    receipts = tools['checked_directory'](base/'profiles'/'.operations')
    receipt = receipts/q['operation_id']
    digest = hashlib.sha256(json.dumps(q,sort_keys=True).encode()).hexdigest()
    if receipt.exists():
        prior = read_json(receipt)
        if prior.get('digest') != digest:
            raise ImageError('duplicate')
        if not prior.get('revision'):
            raise ImageError('interrupted')
        return prior['revision']
    item=profile(base,name)
    if q['expected_revision'] != (item['revision'] if item else ''):
        raise ImageError('revision')
    if q['op']=='rollback':
        if not item or 'previous' not in item:
            raise ImageError('previous')
        folder,_=installer['namespace'](base,name)
        target = image_link(base,folder/'previous')
    else:
        source=resolve(base,q.get('from','default'))
        if 'from_revision' in q and source.name != q['from_revision']:
            raise ImageError('revision')
        target=None
    with receipt.open('x') as f:
        json.dump({'digest':digest}, f)
    candidate=None
    try:
        if target is None:
            candidate = Path(tempfile.mkdtemp(prefix='image.',dir=base/'images'))
            prepare(base,source,candidate,q)
            target=candidate
        try:
            probe(target)
        except subprocess.SubprocessError:
            raise ImageError('probe') from None
        except RuntimeError:
            raise ImageError('probe') from None
        installer['activate'](base,target,name)
        candidate=None
        with tempfile.TemporaryDirectory(dir=receipts) as temp:
            confirm=Path(temp)/'result'
            confirm.write_text(json.dumps({'digest':digest,'revision':target.name}))
            os.replace(confirm,receipt)
        return target.name
    finally:
        if candidate is not None:
            # A failed candidate is private. Never remove a published image.
            folder, history = installer['namespace'](base,name)
            if not (history/candidate.name).is_symlink() and (folder/'current').resolve()!=candidate:
                shutil.rmtree(candidate,ignore_errors=True)


def run(base,q):
    validate(q)
    if q['op'] in ('list','check','resolve'):
        result=catalog(base)
        if q['op']=='check':
            result['updates']=updates()
        if q['op']=='resolve':
            result['resolved']=[tools['pypi_lookup'](s)[0] for s in q['pypi']]
        return result
    if not base.is_dir():
        raise ImageError('missing')
    installer['namespace'](base,'default')
    with (base/'.components-lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        revision=change(base,q)
        return dict(catalog(base), applied_revision=revision)


def main():
    try:
        if len(sys.argv)!=2 or len(sys.argv[1])>16384:
            raise ImageError('arguments')
        q=json.loads(base64.b64decode(sys.argv[1],validate=True))
        return run(Path.home()/'.local/share/relay-workers-v2',q)
    except (ImageError, installer['DownloadError']) as e:
        return dict(error_code=str(e))
    except BlockingIOError:
        return dict(error_code='busy')
    except FileNotFoundError:
        return dict(error_code='cache' if 'q' in locals() and isinstance(q,dict) and q.get('offline') else 'missing')
    except (ValueError, KeyError, TypeError):
        return dict(error_code='arguments')
    except Exception:
        return dict(error_code='build')


if __name__=='__main__':
    print(json.dumps(main(), separators=(',',':')))
