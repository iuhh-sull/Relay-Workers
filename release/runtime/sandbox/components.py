"""Signed, rootless Ubuntu component installation. No maintainer scripts."""
import fcntl, json, os, pathlib, re, runpy, subprocess, sys, tempfile
# Share the deployment probe and atomic activation with SetupSandbox.
installer=runpy.run_path(str(pathlib.Path(__file__).with_name('install-cli.py')))
base=pathlib.Path.home()/'.local/share/relay-workers-v2'
images=(base/'images').resolve(strict=True)
lock=(base/'.components-lock').open('a')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
def image(name):
    candidate=(base/name).resolve(strict=True)
    if candidate.parent!=images or not candidate.name.startswith('image.'):raise ValueError()
    return candidate
def run(args,**kw):
    return subprocess.run(args,check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=850,**kw).stdout
def state(d):
    p=d/'etc/relay-components.json'
    return json.loads(p.read_text()) if p.exists() else {}
src=image('current')
if sys.argv[1]=='rollback':
    dst=image('previous')
elif sys.argv[1]=='install':
    name=sys.argv[2]
    packages=sys.argv[3].split(',')
    commands=sys.argv[4].split(',')
    if not re.fullmatch('[a-z][a-z0-9-]{0,35}',name):raise ValueError()
    for v in packages+commands:
        if not re.fullmatch('[a-z0-9][a-zA-Z0-9.+_-]{0,62}',v):raise ValueError()
    if len(packages)>16 or len(commands)>16:raise ValueError()
    old=state(src)
    small=old.get(name,{}).get('packages')==packages
    if small and old[name].get('commands')==commands:
        print(json.dumps({'active':True,'components':list(old)}))
        sys.exit(0)
    cache=base/'archives'
    apt=['apt-get','-o','Dir::Etc::SourceList='+str(base/'sources.list'),'-o','Dir::Etc::SourceParts=-','-o','Dir::State::lists='+str(base/'lists'),'-o','Dir::State::status=/dev/null','-o','Dir::Cache::archives='+str(cache),'-o','Dir::Cache::pkgcache=','-o','Dir::Cache::srcpkgcache=','-o','Debug::NoLocking=1','-o','Acquire::Retries=1','-o','Acquire::https::Timeout=30','--no-install-recommends','-y']
    run(apt+['--download-only','install']+packages)
    with tempfile.TemporaryDirectory(dir=base) as empty:
        pathlib.Path(empty, 'partial').mkdir()
        rows=run(apt+['-o','Dir::Cache::archives='+empty,'--print-uris','install']+packages).decode().splitlines()
    debs=[line.split()[1] for line in rows if line.startswith("'https:")]
    if not debs or any('/' in d or not d.endswith('.deb') for d in debs):raise ValueError()
    dst=pathlib.Path(tempfile.mkdtemp(prefix='image.',dir=images))
    run(['cp','-a','--reflink=auto',str(src)+'/.',str(dst)])
    for deb in debs:
        run(['dpkg-deb','--extract',str(cache/deb),str(dst)])
    old[name]={'packages':packages,'commands':commands}
    (dst/'etc/relay-components.json').write_text(json.dumps(old))
else:raise ValueError()
for k,entry in state(dst).items():
    for c in entry['commands']:
        if not any((dst/d/c).is_file() and os.access(dst/d/c,os.X_OK) for d in ('usr/bin','usr/local/bin')):raise RuntimeError('entry unavailable')
manifest=dst/'usr/local/codex-package.json'
version=(json.loads(manifest.read_text())['version'] if manifest.exists() else installer['VERSION'])
installer['check_image'](dst, version)
installer['activate'](base,dst)
print(json.dumps({'active':True,'components':list(state(dst))}))
