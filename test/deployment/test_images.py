"""Temporary image, cache, lock and launch fixtures. No network or WSL needed."""
import base64
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import unittest
import urllib.error
from unittest.mock import patch
import uuid
import zipfile

HERE = Path(__file__).resolve().parent
SANDBOX = HERE.parents[1]/'release/runtime/sandbox'
api = runpy.run_path(str(SANDBOX/'images.py'))
installer = api['installer']
tools = api['tools']
ImageError = api['ImageError']


class Images(unittest.TestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(sandbox.cleanup)
        self.home = Path(sandbox.name)
        self.base = self.home/'.local/share/relay-workers-v2'
        self.img = self.base/'images/image.00000000'
        self.img.mkdir(parents=True)
        (self.base/'current').symlink_to(self.img)
        (self.img/'etc').mkdir()
        (self.img/'etc/relay-packages').write_text('python3\n')
        (self.img/'usr/local').mkdir(parents=True)
        (self.img/'usr/local/codex-package.json').write_text(json.dumps(
            dict(entrypoint='bin/codex',target=installer['TARGET'],version=installer['VERSION'])))
        self.build = dict(op='build',name='studio',expected_revision='',confirmed=True,
                          operation_id=str(uuid.uuid4()),offline=True)

    def run_action(self,**changes):
        request=dict(self.build, **changes)
        if request['op']=='rollback':
            request.pop('offline')
        return api['run'](self.base,request)

    def test_pinned_download_retries_transient_headers_only(self):
        url='https://example.invalid/test.bin'
        data=b'approved sample'
        digest=hashlib.sha256(data).hexdigest()
        def fetch():
            return tools['cached'](self.base,url,digest,1024,False)
        for failure in (ConnectionResetError(),urllib.error.HTTPError(url,503,'unavailable',{},None)):
            with patch.dict(tools['cached'].__globals__,fetch=unittest.mock.Mock(side_effect=[failure,io.BytesIO(data)])):
                saved=fetch()
                self.assertEqual(saved.read_bytes(),data)
                self.assertEqual(tools['cached'](self.base,url,digest,1024,True),saved)
                saved.unlink()
        self.assertEqual(list((self.base/'archives').iterdir()),[])

    def test_pinned_download_keeps_incomplete_or_denied_content_out_of_cache(self):
        url='https://example.invalid/test.bin'
        truncated=io.BytesIO(b'part')
        truncated.length=5
        for first,code in [
            (urllib.error.HTTPError(url,407,'fixture-private',{},None),'proxy'),
            (urllib.error.HTTPError(url,503,'fixture-private',{'Retry-After':'10'},None),'network'),
            (urllib.error.URLError(OSError('Tunnel connection failed: 407 fixture-private')),'proxy'),
            (TimeoutError('fixture-private'),'network'),(truncated,'network'),
            (io.BytesIO(b'wrong'),'checksum')]:
            opener=unittest.mock.Mock(side_effect=[first])
            with patch.dict(tools['cached'].__globals__,fetch=opener):
                with self.assertRaisesRegex((ImageError,installer['DownloadError']),'^'+code+'$'):
                    tools['cached'](self.base,url,'0'*64,1024,False)
            self.assertEqual(opener.call_count,1)
            self.assertEqual(list((self.base/'archives').iterdir()),[])
            self.assertEqual((self.base/'current').resolve(),self.img)

    def test_cli_download_backoff_never_repeats_install_or_unapproved_redirect(self):
        data=b'synthetic CLI'
        digest=base64.b64encode(hashlib.sha512(data).digest()).decode()
        good=io.BytesIO(data)
        good.geturl=lambda:installer['URL']
        with patch.dict(installer['package'].__globals__,INTEGRITY=digest), patch('urllib.request.build_opener') as openers:
            op=openers.return_value.open
            op.side_effect=[ConnectionResetError(),good]
            target=installer['package'](self.base)
            self.assertEqual(target.read_bytes(),data)
            self.assertEqual(op.call_count,2)
            target.unlink()
            op.side_effect=[ValueError('redirect')]
            with self.assertRaisesRegex(ValueError,'redirect'):
                installer['package'](self.base)
            self.assertEqual(op.call_count,3)
            self.assertFalse(target.exists())

    def test_setup_cleans_interrupted_image_but_keeps_published_revision(self):
        # Exercise the real shell flow with local package and CLI fixtures.
        # Only the distribution check is substituted on non-Ubuntu builders.
        script = self.home/'setup.sh'
        script.write_text((SANDBOX/'setup.sh').read_text().replace(
            '. /etc/os-release', 'ID=ubuntu; VERSION_CODENAME=fixture; export FIXTURE_PID=$$'))
        helpers = self.home/'bin'
        helpers.mkdir()
        for name, body in {
            'id': 'echo 1000', 'dpkg': 'echo amd64', 'systemctl': 'exit 0',
            'apt-cache': 'exit 1', 'bwrap': 'exit 1', 'systemd-run': 'exit 1',
            'apt-get': r'''
                [[ "$*" == *Acquire::https::AllowRedirect=false* ]] || exit 1
                if [[ "$*" == *--print-uris* ]]; then
                    [[ $MODE != list ]] || exit 1
                    echo "'https://fixture.invalid/cache' sample.deb 1"
                else
                    echo mock > archives/sample.deb
                fi''',
            'dpkg-deb': r'''
                mkdir -p "$3/usr/bin"
                touch "$3/usr/bin/bash"
                chmod +x "$3/usr/bin/bash"
                if [[ $MODE == interrupted && $PPID == "$FIXTURE_PID" ]]; then
                    kill -TERM "$FIXTURE_PID"
                fi
                [[ $MODE != extract ]]''',
        }.items():
            (helpers/name).write_text('#!/bin/bash\n'+body+'\n')
            (helpers/name).chmod(0o700)
        (self.home/'install-cli.py').write_text('''
import os, sys
from pathlib import Path
image = Path(sys.argv[1])
base = image.parent.parent
if os.environ['MODE'] == 'offline':
    sys.exit(8)
registry = base/'profiles/default/revisions'
registry.mkdir(parents=True, exist_ok=True)
(registry/image.name).symlink_to(image)
if os.environ['MODE'] == 'registered':
    sys.exit(9)
(base/'current').unlink()
(base/'current').symlink_to(image)
if os.environ['MODE'] == 'after':
    sys.exit(10)
''')
        (self.base/'previous').symlink_to(self.img)
        keep = {self.img}
        current = self.img
        for phase, code in [('list',4),('extract',5),('interrupted',143),('offline',8),('offline',8),
                            ('registered',9),('after',10),('success',0)]:
            with self.subTest(phase=phase):
                env = dict(HOME=str(self.home), PATH=f'{helpers}:/usr/bin:/bin', MODE=phase)
                result = subprocess.run(['/bin/bash',str(script)],env=env,
                                        capture_output=True,timeout=10)
                self.assertEqual(result.returncode,code,result.stderr)
                if phase in ('registered','after','success'):
                    revisions = {p.resolve(strict=True) for p in
                                 (self.base/'profiles/default/revisions').iterdir()}
                    self.assertEqual(len(revisions-keep),1)
                    if phase != 'registered':
                        current = next(iter(revisions-keep))
                    keep.update(revisions)
                self.assertEqual((self.base/'current').resolve(strict=True),current)
                self.assertEqual((self.base/'previous').resolve(strict=True),self.img)
                self.assertEqual((self.base/'archives/sample.deb').read_text(),'mock\n')
                self.assertEqual(list(self.base.glob('list-cache.*')),[])
                self.assertEqual(set(self.img.parent.iterdir()),keep)

    def test_independent_versions_replay_lock_and_rollback(self):
        self.assertEqual(api['catalog'](self.base)['items'][0]['name'],'default')
        with (self.base/'.components-lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                self.run_action()
        with patch.dict(installer,check_image=lambda *a:None):
            r1=self.run_action()['applied_revision']
            self.assertEqual(r1,self.run_action()['applied_revision'])
            self.assertEqual(api['resolve'](self.base,'default'),self.img)
            self.assertNotEqual(api['resolve'](self.base,'studio'),self.img)
            with self.assertRaisesRegex(ImageError,'duplicate'):
                self.run_action(name='other')
            with self.assertRaisesRegex(ImageError,'revision'):
                self.run_action(operation_id=str(uuid.uuid4()))
            r2=self.run_action(operation_id=str(uuid.uuid4()), expected_revision=r1,
                               **{'from':'studio','from_revision':r1})['applied_revision']
            self.assertNotEqual(r1,r2)
            self.assertEqual(api['resolve'](self.base,'studio',r1).name,r1)
            with self.assertRaises(ImageError):
                api['resolve'](self.base,'default',r1)
            rollback=dict(op='rollback',expected_revision=r2,operation_id=str(uuid.uuid4()))
            self.assertEqual(self.run_action(**rollback)['applied_revision'],r1)
            self.assertEqual(self.run_action(**rollback)['applied_revision'],r1)
            self.assertEqual(api['resolve'](self.base,'studio',r2).name,r2)
            self.assertEqual(api['resolve'](self.base,'studio').name,r1)
            self.assertEqual(api['resolve'](self.base,'default'),self.img)

    def test_failed_probe_and_unknown_versions_cannot_publish(self):
        def no(*args):
            raise RuntimeError('unavailable')
        with patch.dict(installer,check_image=no):
            with self.assertRaisesRegex(ImageError,'probe'):
                self.run_action(name='default',expected_revision=self.img.name)
        self.assertEqual(api['resolve'](self.base,'default'),self.img)
        self.assertEqual(list((self.base/'images').iterdir()),[self.img])
        for value in [dict(name='../other'),dict(packages=['--version']),dict(packages=['http://invalid']),
                      dict(confirmed=False),dict(cli='0.999.0'),dict(offline=1),dict(wheels=['random-module'])]:
            with self.assertRaises(ImageError):
                self.run_action(**value)

    def test_ubuntu_check_uses_lockfile_and_signed_offline_cache(self):
        filename='libx11-6_9.4%3A10+ubuntu1_amd64.deb'
        data=b'Ubuntu package fixture'
        token=hashlib.sha256(data).hexdigest()
        cache=self.base/'archives'
        cache.mkdir()
        (cache/filename).write_bytes(data)
        rows=f"'https://archive.ubuntu.com/ubuntu/pool/a.deb' {filename} {len(data)} SHA256:{token}\n".encode()
        def invoke(args):
            if args[0]=='apt-cache':
                self.assertEqual(args[-1],'pkgnames')
                return b'libx11-6\nlibc++\ng++\n'
            if args[0]=='apt-get':
                self.assertIn('--print-uris',args)
                self.assertIn('Acquire::ForceHash=SHA256',args)
                self.assertIn('Dir::Etc::SourceParts=-',args)
                return rows
            self.assertEqual(args,['dpkg-deb','--extract',str(cache/filename),str(self.img)])
        with patch.dict(tools['install_ubuntu'].__globals__,run=invoke,ubuntu_sources=lambda base:base/'signed.list'):
            tools['install_ubuntu'](self.base,self.img,['libx11-6','libc++','g++'],True)
            with self.assertRaisesRegex(ImageError,'package'):
                tools['install_ubuntu'](self.base,self.img,['libx11.6'],True)
            (cache/filename).write_bytes(b'wrong')
            with self.assertRaisesRegex(ImageError,'checksum'):
                tools['install_ubuntu'](self.base,self.img,['libx11-6'],True)
            rows=rows.replace(b'archive.ubuntu.com',b'unapproved.invalid')
            with self.assertRaisesRegex(ImageError,'source'):
                tools['install_ubuntu'](self.base,self.img,['libx11-6'],True)

    def test_package_manager_group_survives_clone(self):
        self.assertFalse(api['profile'](self.base,'default')['package_managers'])
        self.assertFalse(api['profile'](self.base,'default')['gpu_mounts'])
        with patch.dict(installer,check_image=lambda *a:None), patch.dict(tools,install_ubuntu=lambda *a:[]):
            revision=self.run_action(packages=sorted(installer['PACKAGE_MANAGERS']))['applied_revision']
            self.assertTrue(api['profile'](self.base,'studio')['package_managers'])
            self.assertTrue(api['profile'](self.base,'studio')['gpu_mounts'])
            self.run_action(operation_id=str(uuid.uuid4()),name='copy',**{'from':'studio','from_revision':revision})
            self.assertTrue(api['profile'](self.base,'copy')['package_managers'])
            self.assertFalse(api['profile'](self.base,'default')['package_managers'])

    def test_pypi_lookup_pins_build_cache_and_source_checks(self):
        python=self.img/'usr/lib/python3.12'
        python.mkdir(parents=True)
        (python/'os.py').touch()
        buf=io.BytesIO()
        with zipfile.ZipFile(buf,'w') as archive:
            archive.writestr('some_pkg-1.2.dist-info/WHEEL','Root-Is-Purelib: true\nTag: py3-none-any\n')
            archive.writestr('some_pkg-1.2.dist-info/METADATA','Name: Some-Pkg\nVersion: 1.2\n')
            archive.writestr('some_pkg/__init__.py',b'# fixture')
        wheel=buf.getvalue()
        token=hashlib.sha256(wheel).hexdigest()
        filename='some_pkg-1.2-py3-none-any.whl'
        url='https://files.pythonhosted.org/packages/ab/cd/'+'0'*60+'/'+filename
        row=dict(url=url,filename=filename,digests=dict(sha256=token),packagetype='bdist_wheel')
        data=dict(info=dict(name='Some-Pkg',version='1.2'),urls=[row])
        requests=[]
        def get(source,**kw):
            requests.append(source)
            if source==url:
                return io.BytesIO(wheel)
            self.assertIn(source,['https://pypi.org/pypi/some-pkg/json','https://pypi.org/pypi/some-pkg/1.2/json'])
            return io.BytesIO(json.dumps(data).encode())
        spec=dict(op='resolve',pypi=['some_pkg'])
        with patch.dict(tools['pypi_lookup'].__globals__,fetch=get), patch.dict(installer,check_image=lambda *a:None):
            lock=api['run'](self.base,spec)['resolved'][0]
            self.assertEqual(lock,'some-pkg==1.2 --hash=sha256:'+token)
            self.run_action(pypi=[lock],offline=False)
            self.assertEqual(api['profile'](self.base,'studio')['pypi'],[lock])
            self.assertEqual(requests[-1],url)
            requests.clear()
            self.run_action(operation_id=str(uuid.uuid4()),name='offline',pypi=[lock])
            self.assertEqual(requests,[])
            with self.assertRaisesRegex(ImageError,'checksum'):
                self.run_action(operation_id=str(uuid.uuid4()),name='bad',pypi=[lock.replace(token,'0'*64)],offline=False)
            self.assertIsNone(api['profile'](self.base,'bad'))
            row['url']=url.replace('files.pythonhosted.org','example.invalid')
            with self.assertRaisesRegex(ImageError,'source'):
                api['run'](self.base,spec)
            for token in ('https://example.invalid','some-pkg','name==1.2','--index-url'):
                with self.assertRaisesRegex(ImageError,'arguments'):
                    self.run_action(pypi=[token])

    def test_cached_wheel_hash_and_constrained_extraction(self):
        root=self.img/'usr/lib/python3.12'
        root.mkdir(parents=True)
        (root/'os.py').touch()
        cache=self.base/'archives'
        cache.mkdir()
        wheel=cache/tools['wheel_name']('attrs')
        def archive(name):
            with zipfile.ZipFile(wheel,'w') as z:
                z.writestr('attrs-25.4.0.dist-info/WHEEL','Root-Is-Purelib: true\nTag: py3-none-any\n')
                z.writestr(name,b'example')
        archive('attrs/__init__.py')
        with self.assertRaisesRegex(ImageError,'checksum'):
            tools['install_wheel'](self.base,self.img,'attrs',True)
        with patch.dict(tools['WHEELS'],attrs=('25.4.0','test',tools['sha256'](wheel))):
            tools['install_wheel'](self.base,self.img,'attrs',True)
        self.assertEqual((self.img/'usr/local/lib/python3.12/dist-packages/attrs/__init__.py').read_bytes(),b'example')
        (self.img/'usr/local/lib/python3.12/dist-packages/attrs-25.4.0.dist-info/WHEEL').unlink()
        archive('../outside')
        with patch.dict(tools['WHEELS'],attrs=('25.4.0','test',tools['sha256'](wheel))):
            with self.assertRaisesRegex(ImageError,'wheel'):
                tools['install_wheel'](self.base,self.img,'attrs',True)
        self.assertFalse((self.img/'usr/local/lib/python3.12/outside').exists())

    def test_launch_pins_named_image_quota_and_private_stats(self):
        with patch.dict(installer,check_image=lambda *a:None):
            rev=self.run_action()['applied_revision']
            self.run_action(operation_id=str(uuid.uuid4()),expected_revision=rev)
        launcher=self.home/'systemd-run'
        launcher.write_text('#!/usr/bin/python3 -IB\nimport json,sys\nprint(json.dumps(sys.argv[1:]))')
        launcher.chmod(0o700)
        def start(*args):
            p=subprocess.run(['/bin/bash',str(SANDBOX/'launch.sh'),str(uuid.uuid4()),'0','run',*args],
                             check=True, text=True, capture_output=True, timeout=5,
                             env=dict(HOME=str(self.home),PATH=str(self.home)+':/usr/bin:/bin'))
            return json.loads(p.stdout)
        small=start('32','0','0','450','studio',rev,'800')
        self.assertIn('CPUQuota=450%',small)
        self.assertIn('MemoryMax=32768M',small)
        self.assertIn(str(800*1024**2),small)
        self.assertEqual(small[small.index('RELAY_IMAGE_REVISION')+1],rev)
        self.assertEqual(small[small.index('SYCL_CONFIG_FILE_NAME')+1],'/dev/null')
        big=start('12','0','0','0','studio','current','3800')
        self.assertFalse(any(row.startswith('CPUQuota=') for row in big))
        self.assertEqual(big[big.index('RELAY_DISK_MODE')+1],'disk')
        self.assertEqual(list((self.base/'work').iterdir()),[])
        for args in [('2','0','0','-1'),('2','0','0','65537'),('4','1','0','0','other',rev),
                     ('4','1','0','0','default',rev), ('4','1','0','0','default','current','127')]:
            with self.assertRaises(subprocess.CalledProcessError):
                start(*args)
        # The argument vector may be expanded by systemd-run. Shell
        # expressions in a -c argument would not survive that expansion.
        self.assertNotIn('-c',small)
        self.assertFalse(any('${' in arg for arg in small))
        i=small.index('--inside-unit')
        unit=small[i+1]
        wrapper=Path(small[i-1]).read_text()
        for packages in ('0','1'):
            cli=start('4','0','0','100','studio',rev,'0','0','1',packages)
            self.assertEqual(cli[cli.index('RELAY_PRIVATE_LOOPBACK')+1],packages)
            self.assertEqual(cli[cli.index('RELAY_WORKSPACE_CLI')+1],'1')
        stub=self.home/'cgroup'
        stub.write_text('0::/slice/'+unit+'.service\n')
        stats=self.home/'slice'/(unit+'.service')
        stats.mkdir(parents=True)
        for item in ['memory.current', 'memory.max', 'cpu.stat', 'memory.events','cgroup.procs']:
            (stats/item).touch()
        wrapper=wrapper.replace('/proc/self/cgroup',str(stub)).replace('/sys/fs/cgroup/',str(self.home)+'/')
        args=small[i:]
        args[args.index('/usr/bin/bwrap')]=str(launcher)
        local=self.home/'unit test.sh'
        local.write_text(wrapper.replace('/usr/bin/bwrap',str(launcher)))
        def wrapped():
            return json.loads(subprocess.run(['/bin/bash','-p',str(local),*args],
                                              capture_output=True,text=True,timeout=5,check=True).stdout)
        result=wrapped()
        self.assertEqual(result[-4:],['/usr/bin/python3','-I','-B','/tmp/bridge.py'])
        self.assertIn('/run/relay-stats/memory.current',result)
        self.assertNotIn('/run/relay-stats/cgroup.procs',result)
        self.assertNotIn('/sys/fs/cgroup',result)
        # Older images have a read-only root and no /run mount point.
        (self.base/'images'/rev/'run').rmdir()
        self.assertNotIn('/run/relay-stats/memory.current',wrapped())
        (self.base/'images'/rev/'run').mkdir()
        stub.write_text('0::/other.service\n')
        self.assertNotIn('/run/relay-stats/memory.current',wrapped())


if __name__ == '__main__':
    unittest.main()
