"""Offline activation, bridge, PTY, file and MCP contract checks on Linux."""
import base64
import contextlib
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import types
import unittest
from unittest.mock import patch
import uuid

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
RUNTIME = ROOT / 'release/runtime/sandbox'
CLI = ROOT / 'development/tools/cli-rehearsal/usr/local/bin/codex'


def source(name):
    return RUNTIME / name


def load(name):
    spec = importlib.util.spec_from_file_location(name, source(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


installer = load('install-cli')
client = load('client')
bridge = load('bridge')


class Fixture(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(dir=HERE, prefix='box-')
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.base = self.root / '.local/share/relay-workers-v2'
        self.old = self.base/'images/image.old00001'
        self.new = self.base/'images/image.new00002'
        for item in (self.old, self.new):
            item.mkdir(parents=True)
        self.current = self.base / 'current'
        self.current.symlink_to(self.old)


class Image(Fixture):
    def test_candidate_ca_bundle_uses_only_packaged_roots(self):
        roots=self.new/'usr/share/ca-certificates/mozilla'
        roots.mkdir(parents=True)
        (roots/'b.crt').write_bytes(b'b\n')
        (roots/'a.crt').write_bytes(b'a')
        installer.image_ca_bundle(self.new)
        bundle=self.new/'etc/ssl/certs/ca-certificates.crt'
        self.assertEqual(bundle.read_bytes(),b'a\nb\n')
        self.assertFalse((self.old/'etc/ssl').exists())
        bundle.unlink()
        bundle.symlink_to(self.old/'external')
        with self.assertRaises(ValueError):
            installer.image_ca_bundle(self.new)
        self.assertFalse((self.old/'external').exists())

    def package(self):
        path = self.base / installer.ARCHIVE
        with tarfile.open(path, 'w:gz') as tf:
            for name in installer.FILES:
                data = b'fixture'
                if name.endswith('.json'):
                    data = json.dumps(dict(version=installer.VERSION,
                                           entrypoint='bin/codex', target=installer.TARGET)).encode()
                info = tarfile.TarInfo(f'package/vendor/{installer.TARGET}/{name}')
                info.size = len(data)
                tf.addfile(info, io.BytesIO(data))
        return base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()

    def install(self, expected, code=0, clean=True):
        def run(args, **kw):
            self.assertEqual(args[0], '/bin/bash')
            self.assertEqual(Path(args[1]), source('launch.sh'))
            self.assertEqual(args[4:], ['check', str(self.new)])
            self.assertEqual(self.current.resolve(), self.old)
            for name in installer.FILES:
                self.assertTrue((self.new/'usr/local'/name).is_file())
            probes = [json.loads(line) for line in kw['input'].splitlines()]
            self.assertEqual([item['op'] for item in probes], ['info', 'exec'])
            self.assertIn('codex --version', probes[1]['command'])
            info = dict(available=['codex', 'codex-code-mode-host', 'python3'],
                        loopback_only=True, clean=clean, control_check=True, command_isolation=True)
            result = dict(code=code, timeout=False, isolated=True, stdout='codex-cli '+installer.VERSION+'\n')
            return types.SimpleNamespace(stdout=json.dumps(info)+'\n'+json.dumps(result)+'\n')

        with patch.object(installer, 'INTEGRITY', expected), patch.object(Path,'home',return_value=self.root), \
             patch.object(installer.subprocess,'run',side_effect=run), \
             patch.object(installer.urllib.request,'urlopen',side_effect=AssertionError('offline only')), \
             patch.object(sys,'argv',['install-cli.py',str(self.new)]), contextlib.redirect_stdout(io.StringIO()):
            installer.main()

    def test_verified_activation_preserves_previous(self):
        self.install(self.package())
        self.assertEqual(self.current.resolve(), self.new)
        self.assertEqual((self.base/'previous').resolve(), self.old)
        self.assertTrue(os.access(self.new/'usr/local/bin/codex', os.X_OK))
        self.assertTrue(os.access(self.new/'usr/local/bin/codex-code-mode-host', os.X_OK))
        self.assertFalse(os.access(self.new/'usr/local/codex-package.json', os.X_OK))
        self.assertEqual(list(self.old.iterdir()), [])

    def test_rejects_current_and_external_destinations(self):
        for path in (self.old, self.current, self.root):
            with self.assertRaises(ValueError):
                installer.candidate(self.base,path)
        self.assertEqual(self.current.resolve(), self.old)

    def test_corrupt_cli_keeps_current(self):
        self.package()
        with self.assertRaises(ValueError):
            self.install('wrong')
        self.assertEqual(self.current.resolve(), self.old)
        self.assertEqual(list(self.new.iterdir()), [])

    def test_invalid_cli_keeps_current(self):
        with self.assertRaises(RuntimeError):
            self.install(self.package(), code=127)
        self.assertEqual(self.current.resolve(), self.old)
        self.assertFalse((self.base/'previous').exists())

    def test_failed_isolation_keeps_current(self):
        with self.assertRaises(RuntimeError):
            self.install(self.package(), clean=False)
        self.assertEqual(self.current.resolve(), self.old)

    def test_launch_mounts_both_protocol_files(self):
        folder = self.root/'工具 家目录'
        folder.mkdir()
        for name in ('launch.sh', 'client.py', 'bridge.py', 'command.py'):
            shutil.copyfile(source(name), folder/name)
        stub = self.root/'systemd-run'
        stub.write_text('#!/usr/bin/python3 -IB\nimport json,sys\nprint(json.dumps(sys.argv[1:]))')
        stub.chmod(0o700)
        for command in ('readlink','dirname','basename'):
            (self.root/command).symlink_to(shutil.which(command))
        def launch(*extra):
            args = ['/bin/bash', str(folder/'launch.sh'), str(uuid.uuid4()), '0', *extra]
            run = subprocess.run(args, env=dict(PATH=str(self.root),HOME=str(self.root)),
                                 capture_output=True, text=True, check=True, timeout=5)
            return json.loads(run.stdout)
        for extra, expected in (([],self.old), (['check', str(self.new)],self.new)):
            args = launch(*extra)
            self.assertIn('RuntimeMaxSec=infinity', args)
            self.assertIn('--unshare-all', args)
            self.assertEqual(args[args.index('--chdir')+1], '/work')
            self.assertEqual(args[args.index('--ro-bind')+1], str(expected))
            for name in ('bridge.py','client.py','command.py'):
                offset = args.index(str(folder/name))
                self.assertEqual(args[offset-1], '--ro-bind')
                self.assertEqual(args[offset+1], '/tmp/'+name)
            self.assertEqual(args[-4:], ['/usr/bin/python3','-I','-B','/tmp/bridge.py'])
        for memory in (2, 4, 8, 16, 32, 64, 37, 256):
            args = launch('run',str(memory),'1')
            self.assertIn('MemoryMax=%dM' % (memory*1024), args)
            self.assertIn('LimitNOFILE=%d' % (512 if memory == 2 else 4096), args)
            self.assertIn('TasksMax=%d' % (128 if memory == 2 else 512), args)
            self.assertIn('OOMPolicy=kill', args)
            self.assertIn('--unshare-all', args)
            self.assertEqual(args[args.index('RELAY_PRIVATE_LOOPBACK')+1], '1')
        for bad in (('run','257','0'), ('run','1','0'), ('run','4','invalid'), ('run','4')):
            with self.assertRaises(subprocess.CalledProcessError):
                launch(*bad)

    def test_components_install_retry_rollback_and_lock(self):
        (self.old/'etc').mkdir()
        (self.old/'etc/relay-packages').write_text('fixture')
        (self.base/'archives').mkdir()
        for command in ('readlink','dirname','basename','cp'):
            (self.root/command).symlink_to(shutil.which(command))
        programs = {
            'systemd-run': """
import sys, json, os
assert '--unshare-all' in sys.argv and '--clearenv' in sys.argv
assert [json.loads(line)['op'] for line in sys.stdin]==['info','exec']
print(json.dumps(dict(available=['codex','codex-code-mode-host','python3'],
                      loopback_only=True,control_check=True,command_isolation=True,clean=not bool(os.environ.get('BAD_IMAGE')))))
print(json.dumps(dict(code=0,timeout=False,isolated=True,stdout='codex-cli 0.177.4')))
""",
            'apt-get': """
import sys, os
from pathlib import Path
archives=[Path(arg.split('=',1)[1]) for arg in sys.argv if arg.startswith('Dir::Cache::archives=')]
assert all(p.is_relative_to(Path.home()) for p in archives)
if '--download-only' in sys.argv:
    (archives[0]/'example.deb').write_text('fixture')
else:
    assert '--print-uris' in sys.argv
    print("'https://example.invalid/fixture' example.deb 123")
""",
            'dpkg-deb': """
import sys
from pathlib import Path
assert sys.argv[1]=='--extract'
assert Path(sys.argv[2]).read_text()=='fixture'
path=Path(sys.argv[3])/'usr/bin/example'
assert path.is_relative_to(Path.home())
path.parent.mkdir(parents=True,exist_ok=True)
path.write_text('local fixture')
path.chmod(0o755)
"""}
        for name, content in programs.items():
            path=self.root/name
            path.write_text('#!/usr/bin/python3 -IB\n'+content)
            path.chmod(0o700)
        def component(*args,fail=False,**env):
            reply=subprocess.run([sys.executable, '-I','-B',str(source('components.py')),*args],
                                 cwd=self.root, env={'PATH':str(self.root),'HOME':str(self.root),**env},
                                 text=True,capture_output=True,timeout=8)
            self.assertEqual(reply.returncode != 0, fail,reply.stderr)
            return None if fail else json.loads(reply.stdout)
        install=('install','example','example','example')
        with (self.base/'.components-lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            component(*install,fail=True)
        component(*install,fail=True,BAD_IMAGE='1')
        self.assertEqual(self.current.resolve(), self.old)
        self.assertEqual(component(*install)['components'],['example'])
        published=self.current.resolve()
        self.assertNotEqual(published,self.old)
        self.assertEqual((self.base/'previous').resolve(),self.old)
        self.assertEqual(component(*install)['components'],['example'])
        self.assertEqual(self.current.resolve(),published)
        component('rollback',fail=True,BAD_IMAGE='1')
        self.assertEqual(self.current.resolve(),published)
        self.assertEqual(component('rollback')['components'],[])
        self.assertEqual(self.current.resolve(), self.old)
        self.assertEqual((self.base/'previous').resolve(),published)


# A tiny local client, never the official CLI. It sends the supplied prompt only
# to the temporary HTTP server created by the production PTY adapter.
LOCAL_CLI = '''
import http.client, json, os, sys, tempfile
from pathlib import Path
assert os.isatty(0) and os.isatty(1) and os.isatty(2)
assert os.getpgrp() == os.getpid() == os.tcgetpgrp(0)
assert os.environ['CODEX_HOME'] == os.environ['HOME']
assert Path(tempfile.gettempdir()).parent == Path(os.environ['CODEX_HOME'])
assert not Path(os.environ['CODEX_HOME']).is_relative_to(Path(tempfile.gettempdir()))
port, prompt = sys.argv[1:]
conn = http.client.HTTPConnection('127.0.0.1', int(port), timeout=4)
payload = {'model':'fixture', 'stream':True, 'input':[{'role':'user','content':prompt}]}
conn.request('POST','/v1/responses',json.dumps(payload))
reply = conn.getresponse()
assert reply.status == 200 and reply.read() == b'data: done\\n\\n'
print('received-frame',flush=True)
'''


class Bridge(Fixture):
    def test_split_file_pages_hide_partial_credentials_without_moving_the_cursor(self):
        work = self.root/'work'
        work.mkdir()
        target = work/'page.txt'
        marker = 'sk-' + 'abc12345'*4
        prefix = ('x'*65522)+' '
        with patch.object(bridge, 'root', work):
            target.write_text(prefix+marker+' 끝', encoding='utf8')
            one, meta = bridge.read_page(dict(path='page.txt'))
            self.assertEqual(len(one),65534)
            self.assertTrue(meta['masked'])
            self.assertNotIn(marker[:10],one)
            for args in [meta['resume'],dict(path='page.txt',**meta['next']),dict(path='page.txt',start_column=len(prefix)+6)]:
                page, info=bridge.read_page(args)
                self.assertTrue(info['masked'])
                self.assertNotIn(marker[-10:],page)
                self.assertTrue(page.endswith(' 끝'))
            target.write_text('-----BEGIN PRIVATE KEY-----\nsynthetic-body\n-----END PRIVATE KEY-----\nok',encoding='utf8')
            body, info = bridge.read_page(dict(path='page.txt',start_line=2,end_line=2))
            self.assertNotIn('synthetic-body',body)
            self.assertTrue(info['masked'])
            target.write_text('api_key=process.env.EXAMPLE\nsk_user_column',encoding='utf8')
            result, info = bridge.read_page(dict(path='page.txt',start_column=7))
            self.assertEqual(result,'y=process.env.EXAMPLE\nsk_user_column')
            self.assertFalse(info.get('masked'))
            for prefix in ('sk-','pk-','ghp_','gho_','ghs_','github_pat_','hf_'):
                target.write_text(('z'*270000)+' '+prefix+'38471625'*4,encoding='utf8')
                value, info = bridge.read_page(dict(path='page.txt',start_column=270002+len(prefix)))
                self.assertNotIn('38471625',value,prefix)
            for label in ('password =','Bearer','"api_key":'):
                plain = 'plain_value'
                for key in ('x'*len(label),label):
                    target.write_text(key+'\n\n  '+plain,encoding='utf8')
                    value, info = bridge.read_page(dict(path='page.txt',start_line=3))
                    self.assertEqual(plain in value,key!=label)
            spaces = '\t\n\v\f\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff' + ''.join(map(chr,range(0x2000,0x200b)))
            for ch in spaces:
                for label in ('Bearer','password ='):
                    target.write_text(label+'\n'+ch+'  value-fragment',encoding='utf8')
                    value, info = bridge.read_page(dict(path='page.txt',start_line=2))
                    self.assertNotIn('value-fragment',value)
            for field in ('password:string,','password: string;', 'password:string}'):
                target.write_text(field,encoding='utf8')
                value, info = bridge.read_page(dict(path='page.txt',start_column=8))
                self.assertEqual(value,field[7:])
                self.assertNotIn('masked',info)

    def test_read_resume_same_length_change_and_bounded_utf8(self):
        work = self.root/'work'
        work.mkdir()
        target = work/'page.txt'
        section = '🌿"\\' * 22000 + '\n'
        original = 'first\n' + section + 'extra\n'
        target.write_bytes(original.encode())
        args = dict(path='page.txt', start_line=2, end_line=2)
        with patch.object(bridge,'root',work):
            first = bridge.dispatch(dict(op='read_page', **args))
            self.assertTrue(first['truncated'])
            self.assertEqual(set(first['next']), {'start_line','start_column'})
            self.assertEqual(first['next'], {'start_line':2,'start_column':len(first['text'])+1})
            resume = first['resume']
            self.assertEqual(resume, dict(path='page.txt', end_line=2, page_version=hashlib.sha256(original.encode()).hexdigest(), **first['next']))
            target.write_bytes(original.replace('🌿','🍂').encode())
            self.assertEqual(target.stat().st_size, len(original.encode()))
            with self.assertRaisesRegex(ValueError,'^page changed$'):
                bridge.dispatch(dict(op='read_page', **resume))
            legacy = bridge.dispatch(dict(op='read_page', path='page.txt', **first['next']))
            self.assertIn('🍂',legacy['text'])
            target.write_bytes(original.encode())
            combined = first['text']
            page = first
            for _ in range(10):
                if not page['truncated']:
                    break
                self.assertLessEqual(len(json.dumps(page['text'],ensure_ascii=False).encode()),65536)
                page = bridge.dispatch(dict(op='read_page', **page['resume']))
                combined += page['text']
            self.assertEqual(combined,section)
            self.assertNotIn('resume',page)
            self.assertEqual(page['next'],dict(start_line=3,start_column=1))
            for bad in [None,False,2,[],{},'0'*63,'a'*65,'A'*64,'0'*64+'\n']:
                with self.assertRaisesRegex(ValueError,'^invalid arguments$'):
                    bridge.read_page(dict(resume,page_version=bad))

    def test_mcp_read_resume_permit_and_safe_error(self):
        work = self.root/'work'
        work.mkdir()
        target = work/'page.txt'
        original = 'abc\n' * 22000
        target.write_bytes(original.encode())
        events = []
        def call(args=None):
            req = dict(id=1,method='tools/list') if args is None else dict(id=1,method='tools/call',params=dict(name='read_file',arguments=args))
            stdin = types.SimpleNamespace(buffer=io.BytesIO((json.dumps(req)+'\n').encode()))
            with patch.object(bridge,'root',work), patch.object(bridge.sys,'stdin',stdin), \
                 patch.object(bridge,'record',lambda _,row:events.append(dict(row))), \
                 contextlib.redirect_stdout(io.StringIO()) as out:
                bridge.mcp('read',uuid.uuid4().hex)
            return json.loads(out.getvalue())['result']
        spec = next(t for t in call()['tools'] if t['name']=='read_file')
        self.assertIn('resume',spec['description'])
        self.assertEqual(spec['inputSchema']['required'],['path'])
        self.assertEqual(spec['inputSchema']['properties']['page_version']['pattern'],'^[a-f0-9]{64}$')
        first = call(dict(path='page.txt'))
        self.assertEqual(json.loads(first['content'][1]['text']), first['_meta'])
        resume = first['_meta']['resume']
        self.assertNotIn('end_line',resume)
        self.assertEqual(first['_meta']['next'],dict(start_line=13107,start_column=1))
        second = call(resume)
        self.assertEqual(''.join(json.loads(p['content'][0]['text']) for p in (first,second)),original)
        self.assertNotIn('resume',second['_meta'])
        wire = json.dumps(resume,ensure_ascii=False,sort_keys=True,separators=(',',':')).encode()
        self.assertEqual(events[-2]['arguments_sha256'],hashlib.sha256(wire).hexdigest())
        self.assertNotIn(resume['page_version'],json.dumps(events))
        target.write_bytes(b'xyz\n'*22000)
        stale = call(resume)
        self.assertTrue(stale['isError'])
        self.assertIn('page_changed',stale['content'][0]['text'])
        self.assertIn('Restart',stale['content'][0]['text'])
        for private in ('xyz','page.txt',resume['page_version']):
            self.assertNotIn(private,json.dumps(stale))
        invalid = call(dict(resume,page_version='private-marker'))
        self.assertIn('invalid_arguments',invalid['content'][0]['text'])
        self.assertNotIn('private-marker',json.dumps(invalid))
        self.assertNotIn('isError',call(dict(path='page.txt')))

    def test_clean_mounts_checks_any_home_directory(self):
        homes=self.root/'homes'
        homes.mkdir()
        scan=os.scandir
        with patch.object(bridge.os.path,'exists',return_value=False), \
             patch.object(bridge.os,'scandir',side_effect=lambda path:scan(homes)):
            self.assertTrue(bridge.clean_mounts())
            (homes/'another-test-account').mkdir()
            self.assertFalse(bridge.clean_mounts())

    def test_mcp_faults_preserve_the_next_call_and_never_echo_input(self):
        work = self.root/'work'
        work.mkdir()
        (work/'bad.bin').write_bytes(b'\xff')
        (work/'large.txt').write_text('X'*65535+'好')
        (work/'.gitignore').write_text('tmp')
        cases = [('read_file',{'path':'../private-marker'},'outside_work_dir'),
                 ('read_file',{'path':'.env'},'path_dot_prefix_forbidden'),
                 ('read_file',{'path':'bad.bin'},'not_utf8_text'),
                 ('read_file',{'path':'not-there'},'not_found'),
                 ('write_file',{'path':'other','text':'private-marker'},'missing_write_permission'),
                 ('apply_patch',{'patch':'private-marker'},'missing_write_permission'),
                 ('read_file',{'file':'private-marker'},'invalid_arguments')]
        calls = [dict(id=i,method='tools/call',params=dict(name=name,arguments=value))
                 for i,(name,value,_) in enumerate(cases+[
                     ('read_file',dict(path='large.txt'),None),('read_file',dict(path='.gitignore'),None)])]
        stdin = types.SimpleNamespace(buffer=io.BytesIO(b'invalid-json\n'+
            b''.join(json.dumps(q).encode()+b'\n' for q in calls)))
        records = []
        with patch.object(bridge,'root',work),patch.object(bridge.sys,'stdin',stdin), \
             patch.object(bridge,'record',lambda _id,row:records.append(dict(row))), \
             contextlib.redirect_stdout(io.StringIO()) as out:
            bridge.mcp('read',uuid.uuid4().hex)
        self.assertNotIn('private-marker',out.getvalue())
        bad,*replies = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual(bad['error']['code'],-32700)
        for reply,(_,_,code) in zip(replies,cases):
            self.assertTrue(reply['result']['isError'])
            self.assertIn(code,reply['result']['content'][0]['text'])
        self.assertTrue(records[-3]['truncated'])
        self.assertNotIn('isError',replies[-2]['result'])
        self.assertEqual(json.loads(replies[-2]['result']['content'][0]['text']),'X'*65534)
        self.assertTrue(replies[-2]['result']['_meta']['truncated'])
        self.assertEqual(json.loads(replies[-1]['result']['content'][0]['text']),'tmp')
        self.assertFalse((work/'other').exists())

    def test_poll_retry_with_same_id_keeps_the_original_receipt(self):
        q=dict(op='poll',rpc_id=str(uuid.uuid4()),keys='YQ==')
        lines = [q,q,dict(op='poll',rpc_id=str(uuid.uuid4()))]
        stdin=types.SimpleNamespace(buffer=io.BytesIO(b''.join(json.dumps(row).encode()+b'\n' for row in lines)))
        with patch.object(bridge.sys,'stdin',stdin),patch.object(bridge.sys,'argv',['bridge.py']), \
             patch.object(bridge,'dispatch',side_effect=[dict(sequence=1),dict(sequence=2)]) as dispatch, \
             contextlib.redirect_stdout(io.StringIO()) as out:
            bridge.main()
        self.assertEqual(dispatch.call_count,2)
        self.assertEqual([json.loads(line)['sequence'] for line in out.getvalue().splitlines()],[1,1,2])

    def test_stage_mcp_collect_and_ledger(self):
        work = self.root / 'work'
        work.mkdir()
        records = []
        with patch.object(bridge, 'root', work):
            data = base64.b64encode('中文'.encode()).decode()
            self.assertTrue(bridge.dispatch(dict(op='put',name='input.txt',data=data))['ok'])
            self.assertEqual(bridge.dispatch(dict(op='get',name='input.txt'))['data'],data)
            calls = [
                dict(id=1, method='initialize',params={'protocolVersion':'2025-11-25'}),
                dict(id=2, method='tools/list',params={}),
                dict(id=3, method='tools/call',params=dict(name='write_file',
                     arguments={'path':'output.txt','text':'done'}))
            ]
            stdin = types.SimpleNamespace(buffer=io.BytesIO(
                ''.join(json.dumps(q)+'\n' for q in calls).encode()))
            with patch.object(bridge.sys,'stdin',stdin), contextlib.redirect_stdout(io.StringIO()) as out, \
                 patch.object(bridge,'record',lambda _id,row: records.append(dict(row))):
                bridge.mcp('write',uuid.uuid4().hex)
            result = [json.loads(line)['result'] for line in out.getvalue().splitlines()]
            self.assertEqual(result[0]['protocolVersion'],'2025-11-25')
            self.assertEqual({item['name'] for item in result[1]['tools']},{'list_files','view_image','read_file','write_file','edit_file','apply_patch'})
            self.assertEqual([item['state'] for item in records],['started','finished'])
            self.assertEqual(records[0]['execution_id'],records[1]['execution_id'])
            self.assertEqual(records[1]['result_sha256'],hashlib.sha256(result[2]['content'][0]['text'].encode()).hexdigest())
            files = dict(bridge.dispatch({'op':'list'})['files'])
            self.assertEqual(files, {'input.txt':6, 'output.txt':4})

    @unittest.skipUnless(CLI.is_file(), 'requires the pinned project CLI')
    def test_patch_uses_pinned_cli_and_existing_permits(self):
        work = self.root / 'work'
        work.mkdir()
        (work/'file.txt').write_text('old\n')
        (work/'gone').write_text('obsolete')
        block = ('*** Begin Patch\n*** Update File: file.txt\n*** Move to: dir/新名字.txt\n'
                 '@@\n-old\n+new\n*** Delete File: gone\n*** Add File: other\n+added\n*** End Patch')
        args = dict(patch=block)
        requests = [dict(id=i, method='tools/call', params=dict(name='apply_patch', arguments=args))
                    for i in [1,2]]
        # EOF cancels queued calls. Keep the simulated peer alive for both replies.
        class Peer(io.BytesIO):
            def __iter__(self):
                while line := self.readline():
                    yield line
                deadline = time.monotonic() + 5
                while out.getvalue().count('\n') < 2 and time.monotonic() < deadline:
                    time.sleep(.01)
        stdin = types.SimpleNamespace(buffer=Peer(
            ''.join(json.dumps(q)+'\n' for q in requests).encode()))
        events = []
        with patch.object(bridge, 'root', work), patch.object(bridge, 'CODEX', str(CLI)), \
             patch.object(bridge.sys,'stdin',stdin), contextlib.redirect_stdout(io.StringIO()) as out, \
             patch.object(bridge, 'record', lambda _id, event: events.append(dict(event))), \
             patch.object(bridge, 'authorize', side_effect=[False, True]) as authorization:
            bridge.mcp('write', uuid.uuid4().hex, None, 'fixture')
        denied, allowed = [json.loads(row)['result'] for row in out.getvalue().splitlines()]
        self.assertTrue(denied['isError'])
        self.assertTrue(json.loads(allowed['content'][0]['text'])['ok'])
        self.assertEqual([e['state'] for e in events], ['started', 'finished'])
        self.assertEqual(authorization.call_count, 2)
        self.assertEqual(authorization.call_args.args[2]['arguments_sha256'],
                         hashlib.sha256(json.dumps(args, ensure_ascii=False, separators=(',',':')).encode()).hexdigest())
        self.assertEqual((work/'dir/新名字.txt').read_text(), 'new\n')
        self.assertEqual((work/'other').read_text(), 'added\n')
        self.assertFalse((work/'file.txt').exists() or (work/'gone').exists())

    @unittest.skipUnless(CLI.is_file(), 'requires the pinned project CLI')
    def test_patch_rejects_outside_copy_and_discards_failed_hunks(self):
        work = self.root / 'work'
        work.mkdir()
        marker = self.root/'marker'
        marker.write_text('unchanged')
        (work/'link').symlink_to(marker)
        (work/'folder').symlink_to(self.root)
        (work/'sample').write_text('old\n')
        with patch.object(bridge, 'root', work), patch.object(bridge, 'CODEX', str(CLI)):
            for name in ['../marker', str(marker), '.private', 'link', 'folder/marker']:
                with self.subTest(name=name), self.assertRaises((ValueError, OSError)):
                    bridge.patch_copy('*** Begin Patch\n*** Add File: '+name+'\n+replacement\n*** End Patch')
            with self.assertRaisesRegex(ValueError, 'patch rejected'):
                bridge.patch_copy('*** Begin Patch\n*** Add File: other\n+created\n'
                                  '*** Update File: sample\n@@\n-missing\n+new\n*** End Patch')
        self.assertFalse((work/'other').exists())
        self.assertEqual((work/'sample').read_text(), 'old\n')
        self.assertEqual(marker.read_text(), 'unchanged')

    def test_real_pty_synthetic_http_handoff_and_reply(self):
        executable = self.root/'offline.py'
        executable.write_text(LOCAL_CLI)
        original_tmp = tempfile.TemporaryDirectory
        def temp_home(**kw):
            self.assertIn(kw['dir'], ('/dev','/tmp'))
            return original_tmp(dir=self.root)
        def arguments(q, port, event_id, command_gate=None, permit_gate=None):
            return [sys.executable,'-I','-B',str(executable),str(port),q['confirmedPrompt']]
        def loader(path):
            self.assertEqual(path,'/tmp/client.py')
            def create(q):
                terminal = client.Terminal(q)
                terminal.report = self.root / terminal.report.name
                return terminal
            return {'Terminal':create}
        def poll(op, **fields):
            event = bridge.dispatch(dict(op=op,rows=24,cols=80,keys='',**fields))
            self.assertTrue(set(('disconnected','request','terminal','events','keyCapacity',
                                'frameCapacity','finished','code')).issubset(event))
            self.assertFalse(event['disconnected'])
            return event
        with patch.object(runpy,'run_path',side_effect=loader), \
             patch.object(client,'arguments',side_effect=arguments), \
             patch.object(tempfile,'TemporaryDirectory',side_effect=temp_home), \
             patch.dict(os.environ,dict(HOME=str(self.root),PATH='/usr/bin:/bin'),clear=True):
            try:
                for action, event, prompt in [('open','poll','先做任务'),('prepare','probe','接续')]:
                    self.assertTrue(bridge.dispatch(dict(op=action,confirmedPrompt=prompt))['opened'])
                    deadline = time.monotonic() + 5
                    while True:
                        packet = poll(event)
                        self.assertFalse(packet['finished'])
                        if packet['request']:
                            break
                        self.assertLess(time.monotonic(), deadline)
                    body = json.loads(base64.b64decode(packet['request']['body']))
                    self.assertEqual(body['input'][-1]['content'],prompt)
                previous = bridge.terminal
                self.assertTrue(bridge.dispatch({'op':'switch'})['switched'])
                self.assertFalse(previous.thread.is_alive(), '已切换的 HTTP 服务仍在等待回复')
                self.assertFalse(Path(previous.home.name).exists())
                frames=[dict(code=200,end=True,data=base64.b64encode(b'data: done\n\n').decode())]
                output = bytearray()
                deadline = time.monotonic() + 5
                while True:
                    packet = poll('poll',frames=frames)
                    frames=[]
                    output.extend(base64.b64decode(packet['terminal']))
                    if packet['finished']:
                        self.assertEqual(packet['code'],0)
                        break
                    self.assertLess(time.monotonic(),deadline)
                self.assertIn(b'received-frame',output)
            finally:
                self.assertEqual(bridge.dispatch({'op':'halt'}),{'halted':True})


if __name__ == '__main__':
    unittest.main()
