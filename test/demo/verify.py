"""Validate the distributed bytes. No real provider, installation or external call."""
from pathlib import Path, PurePosixPath
from hashlib import sha256
from zipfile import ZipFile
from tempfile import TemporaryDirectory
from subprocess import run
import os
import json

here=Path(__file__).resolve().parent
root=here.parents[1]
dist=root/'dist'


def sums(data):
    result={}
    for line in data.decode('utf-8').splitlines():
        digest, name=line.split('  ',1)
        path=PurePosixPath(name)
        if not name or name in result or name!=str(path) or path.is_absolute() or '..' in path.parts or '\\' in name:
            raise ValueError('异常的校验路径')
        result[name]=digest
    return result


def verify_archive(folder, package, fingerprint):
    name=package.stem
    if sha256(package.read_bytes()).hexdigest()!=fingerprint:
        raise ValueError('包摘要不一致')
    with ZipFile(package) as z:
        files=sums(z.read(name+'/SHA256SUMS'))
        paths=[name+'/'+f for f in [*files,'SHA256SUMS']]
        if sorted(paths)!=sorted(z.namelist()) or len(set(s.casefold() for s in paths))!=len(paths):
            raise ValueError('压缩包清单不符')
        for file,digest in files.items():
            if sha256(z.read(name+'/'+file)).hexdigest()!=digest:
                raise ValueError(file)
        z.extractall(folder)
    print(name,len(files),fingerprint,flush=True)
    return folder/name


def main():
    version=json.loads((root/'package.json').read_text())['version']
    product=f'Relay-Workers-{version}.zip'
    archives=sums((dist/'SHA256SUMS').read_bytes())
    if set(archives)!={product}:
        raise ValueError('发行清单应只包含当前版本')
    with TemporaryDirectory(dir=here,prefix='解压验证 ') as stage:
        base=Path(stage)
        pkg=verify_archive(base,dist/product,archives[product])
        plugin=pkg/'plugins/relay-workers'
        for file,digest in sums((plugin/'SHA256SUMS').read_bytes()).items():
            if sha256((plugin/file).read_bytes()).hexdigest()!=digest:raise ValueError(file)
        names=json.loads((plugin/'.mcp.json').read_text())['mcpServers']
        if list(names)!=['relay-workers-v2'] or names['relay-workers-v2']['args']!=['server.mjs']:
            raise ValueError('MCP 入口未绑定正式版本')
        env=dict(os.environ,RELAY_TEST_PLUGIN=str(plugin))
        def check(*cmd):
            print(' '.join(cmd),flush=True)
            run(cmd,env=env,cwd=root,timeout=240,check=True)
        for script in ('server.mjs','client.mjs','panel/app.js'):
            check('node','--check',str(plugin/script))
        print('发行包解压、清单与入口验证完成',flush=True)


if __name__=='__main__':
    main()
