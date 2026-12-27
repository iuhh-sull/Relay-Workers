"""Run Windows entry scripts under pwsh with disposable CLI stand-ins.

This fixture uses Linux PowerShell. It never uses a real Codex installation,
a user profile, WSL, or a model. Run from the project root with
python3 -B test/deployment/test_windows.py -v
"""
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest
import urllib.parse
import zipfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BUNDLED = ROOT / 'development/tools/deploy-check/opt/microsoft/powershell/7/pwsh'
PWSH = shutil.which('pwsh') or (str(BUNDLED) if BUNDLED.is_file() else None)
NODE = shutil.which('node')
UUID = '3c08d173-3cd3-4384-8407-4fa10a046538'
URL = 'http://127.0.0.1:48244/w/' + UUID + '/'
SLOT = 'relay-workers@relay-local-v2'
VERSION = json.loads((ROOT/'package.json').read_text())['version']
FAKE_CODEX = '''#!/usr/bin/python3 -I
import json, shutil, os, sys
from pathlib import Path
home=Path(os.environ['CODEX_HOME'])
assert (home/'.fixture').is_file()
args=sys.argv[1:]
with (home/'calls.jsonl').open('a') as f: print(json.dumps(args),file=f)
slot='relay-workers@relay-local-v2'
market='relay-local-v2'
catalog=Path(os.environ['LOCALAPPDATA'])/'CodexWorkersV2'/market
cache=home/'plugins/cache'/market/'relay-workers'
versions=list(cache.iterdir()) if cache.is_dir() else []
version=versions[0].name if versions else 'uninstalled'
dest=cache/version
if args==['plugin','list','--marketplace',market,'--json']:
 if os.getenv('LIST_FAILURE'): sys.exit(2)
 source=catalog if not os.getenv('OTHER_MARKET') else home/'foreign'
 row=dict(pluginId=slot,installed=True,enabled=True,version=version,
     source=dict(source='local',path=str(source/'plugins/relay-workers')),
     marketplaceSource=dict(sourceType='local',source=str(source)))
 print(json.dumps({'installed':[row] if dest.is_dir() else []}))
elif args==['plugin','marketplace','add',str(catalog),'--json']:
 assert (catalog/'.agents/plugins/marketplace.json').is_file()
 assert (catalog/'plugins/relay-workers/.codex-plugin/plugin.json').is_file()
 (home/'market').write_text('ok')
 print(json.dumps({'marketplaceName':market}))
elif args==['plugin','add',slot,'--json']:
 assert (home/'market').exists()
 version=json.loads((catalog/'plugins/relay-workers/.codex-plugin/plugin.json').read_text())['version']
 dest=cache/version
 assert version in ('2.3.1','2.4.0','2.4.1','2.4.2','2.5.0','2.6.0','2.7.0')
 for old in versions:shutil.rmtree(old)
 shutil.copytree(catalog/'plugins/relay-workers',dest)
 if version==os.getenv('FAIL_ADD_AFTER_COPY'):sys.exit(3)
 print(json.dumps({'pluginId':slot,'version':version,'installedPath':str(dest)}))
elif args==['plugin','remove',slot]:
 assert (home/'.fixture').exists()
 (home/'disabled').touch()
elif args==['plugin','marketplace','remove',market]:
 assert (home/'disabled').exists()
 (home/'unregistered').touch()
elif args==['mcp','get','relay-workers-v2','--json']:
 if not dest.is_dir() and not os.getenv('MCP_CONFLICT'):sys.exit(1)
 launch=dict(type='stdio',command='node',args=['server.mjs'],cwd=str(dest)+'/.')
 launch.update(json.loads(os.getenv('MCP_OVERRIDE','{}')))
 print(json.dumps({'name':'relay-workers-v2','enabled':not os.getenv('DISABLE_MCP'),'transport':launch}))
else: sys.exit(19)
'''
FAKE_WSL = '''#!/usr/bin/python3 -I
import json, os, sys
from pathlib import Path
home=Path(os.environ['CODEX_HOME'])
assert (home/'.fixture').is_file()
args=sys.argv[1:]
with (home/'calls.jsonl').open('a') as f: print(json.dumps(args),file=f)
expected=os.getenv('RELAY_WSL_DISTRO','').strip() or os.getenv('EXPECTED_WSL_DISTRO','')
if expected:
 assert args[:2]==['-d',expected]
 args=args[2:]
if args[:3]==['--exec','wslpath','-u']:
 print('/mnt/c/模拟 路径/plugins/relay-workers')
elif args[:3]==['--exec','/bin/bash','/mnt/c/模拟 路径/plugins/relay-workers/sandbox/setup.sh']:
 if os.getenv('SETUP_FAILURE'): sys.exit(5)
else: sys.exit(19)
'''


def write_exe(path, text):
    path.write_text(text, encoding='utf-8')
    path.chmod(0o700)


def write_manifest(folder):
    manifest = folder/'SHA256SUMS'
    rows = []
    for path in sorted(folder.rglob('*')):
        if path.is_file() and path != manifest:
            rows.append(f'{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.relative_to(folder).as_posix()}\n')
    manifest.write_text(''.join(rows), encoding='utf-8')


@unittest.skipUnless(PWSH and NODE and os.name == 'posix', '需要 Linux pwsh 7 和 Node.js 24')
class WindowsDeployment(unittest.TestCase):
    maxDiff = 2500

    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=HERE, prefix='win-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root/'home'
        self.cli_home = self.home/'test codex'
        self.cli_home.mkdir(parents=True)
        (self.cli_home/'.fixture').touch()
        (self.cli_home/'config.toml').write_text('# empty fixture\n')
        self.local = self.home/'Local Data'
        self.local.mkdir()
        self.store = self.local/'CodexWorkersV2'
        self.old = self.local/'CodexWorkers'
        self.old.mkdir()
        (self.old/'unchanged').write_text('keep')
        self.package = self.root/'试用 包'
        shutil.copytree(ROOT/'release/windows', self.package)
        catalog = self.package/'.agents/plugins'
        catalog.mkdir(parents=True,exist_ok=True)
        (self.package/'marketplace.json').rename(catalog/'marketplace.json')
        self.plugin = self.package/'plugins/relay-workers'
        (self.plugin/'.codex-plugin').mkdir(parents=True)
        (self.plugin/'.codex-plugin/plugin.json').write_text(json.dumps(dict(name='relay-workers',version=VERSION)))
        (self.plugin/'.mcp.json').write_text('{"mcpServers":{"relay-workers-v2":{"command":"node"}}}')
        (self.plugin/'profiles.json').write_text('{"fixture":1}')
        (self.plugin/'server.mjs').write_text(f'console.log("{URL}" + (process.argv[3] ? "#"+process.argv[3] : ""))')
        (self.plugin/'client.mjs').write_text('// fixture')
        (self.plugin/'panel').mkdir()
        (self.plugin/'panel/app.js').write_text('// fixture')
        write_manifest(self.plugin)
        self.bin = self.root/'bin'
        self.bin.mkdir()
        (self.bin/'node.exe').symlink_to(NODE)
        write_exe(self.bin/'codex.exe', FAKE_CODEX)
        write_exe(self.bin/'wsl.exe', FAKE_WSL)
        self.dest = self.cli_home/'plugins/cache/relay-local-v2/relay-workers'/VERSION
        self.market = self.store/'relay-local-v2'
        self.source = self.market/'plugins/relay-workers'
        self.env = dict(HOME=str(self.home), USERPROFILE=str(self.home), LOCALAPPDATA=str(self.local),
                        PATH=str(self.bin), CODEX_HOME=str(self.cli_home),
                        XDG_CACHE_HOME=str(self.home/'.cache'), XDG_CONFIG_HOME=str(self.home/'.config'),
                        TMPDIR=str(self.root), DOTNET_CLI_TELEMETRY_OPTOUT='1',
                        POWERSHELL_TELEMETRY_OPTOUT='1', POWERSHELL_UPDATECHECK='Off', LANG='C.UTF-8')

    def invoke(self, *args, script='manage.ps1', fail=False, **env):
        cmd = [PWSH, '-NoLogo', '-NoProfile', '-NonInteractive', '-File',
               str(self.package/script), *args]
        run = subprocess.run(cmd, cwd=self.root, env={**self.env, **env},
                             text=True, capture_output=True, timeout=20)
        self.assertEqual(run.returncode != 0, fail, str(args) + '\n' + run.stdout + run.stderr)
        self.assertEqual((self.old/'unchanged').read_text(), 'keep')
        return run.stdout.strip() if not fail else run.stderr

    def calls(self):
        log = self.cli_home/'calls.jsonl'
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def test_former_entry_does_not_start_live(self):
        self.dest.mkdir(parents=True)
        (self.dest/'server.mjs').write_text(f'console.log("{URL}")')
        self.assertIn('-Demo', self.invoke('-Demo','-UrlOnly',script='Open-Workbench.ps1',fail=True))
        self.assertIn('-Demo', self.invoke('-Demo:$false','-UrlOnly',script='Open-Workbench.ps1',fail=True))
        self.assertEqual(self.calls(), [])
        self.assertFalse(self.store.exists())

    def test_rejects_old_node_and_unexpected_address(self):
        (self.bin/'node.exe').unlink()
        write_exe(self.bin/'node.exe', '#!/bin/sh\necho 22.8.0\n')
        self.assertIn('24', self.invoke('-UrlOnly', script='Open-Workbench.ps1', fail=True))
        (self.bin/'node.exe').unlink()
        (self.bin/'node.exe').symlink_to(NODE)
        for bad in (URL.replace('127.0.0.1', 'example.invalid'), URL.replace('48244', '65536')):
            (self.plugin/'server.mjs').write_text(f'console.log("{bad}")')
            self.invoke('-UrlOnly', script='Open-Workbench.ps1', fail=True)

    def test_live_launch_with_job_and_cache(self):
        self.assertEqual(self.invoke('-UrlOnly', '-Job', UUID, script='Open-Workbench.ps1'), URL+'#'+UUID)
        self.dest.mkdir(parents=True)
        (self.dest/'server.mjs').write_text(f'console.log("{URL.replace("48244","58244")}")')
        self.assertEqual(self.invoke('-UrlOnly', script='Open-Workbench.ps1'), URL.replace('48244','58244'))
        self.store.mkdir(exist_ok=True)
        marker=self.store/'desk.json'
        desk=dict(instance=UUID,port=48244,entry=str(self.dest/'server.mjs'))
        marker.write_text(json.dumps(desk))
        self.assertIn('原后台未停止',self.invoke('-UrlOnly','-Local',script='Open-Workbench.ps1',fail=True))
        self.assertEqual(json.loads(marker.read_text()),desk)
        desk['entry']=str(self.plugin/'server.mjs')
        marker.write_text(json.dumps(desk))
        self.assertEqual(self.invoke('-UrlOnly', '-Local', script='Open-Workbench.ps1'), URL)
        self.invoke('-UrlOnly', '-Job', 'bad', script='Open-Workbench.ps1', fail=True)

    def test_launcher_follows_rollback_and_respects_local(self):
        previous = self.dest.parent/'2.3.1'
        previous.mkdir(parents=True)
        restored = URL.replace('48244', '58244')
        (previous/'server.mjs').write_text(f'console.log("{restored}")')
        self.assertEqual(self.invoke('-UrlOnly', script='Open-Workbench.ps1'),restored)
        self.store.mkdir()
        desk=dict(instance=UUID,port=48244,entry=str(self.plugin/'server.mjs'))
        (self.store/'desk.json').write_text(json.dumps(desk))
        self.assertEqual(self.invoke('-Local','-UrlOnly', script='Open-Workbench.ps1'),URL)

    def test_vault_token_normalization(self):
        shutil.copyfile(ROOT/'release/runtime/vault.ps1', self.plugin/'vault.ps1')
        (self.package/'token-test.ps1').write_text(r'''
. (Join-Path $PSScriptRoot 'plugins/relay-workers/vault.ps1') -Action library
$value=ConvertTo-SecureString -AsPlainText -Force -String "  example-key `r`n"
try { if((Get-WorkerToken $value) -cne 'example-key'){throw 'trim failed'} }
finally {$value.Dispose()}
foreach($bad in @('  ', 'test key', "test`tkey", "test`nkey")){
 $value=ConvertTo-SecureString -AsPlainText -Force -String $bad
 try { $null=Get-WorkerToken $value } catch { continue } finally { $value.Dispose() }
 throw 'invalid input accepted'
}
'OK'
''')
        self.assertEqual(self.invoke(script='token-test.ps1'), 'OK')

    def test_configure_preserves_profile_and_detects_damage(self):
        self.invoke('-Action','Configure')
        profile = self.store/'profiles.json'
        self.assertEqual(profile.read_text(), '{"fixture":1}')
        profile.write_text('{"fixture":2}')
        self.invoke('-Action', 'Configure')
        self.assertEqual(profile.read_text(), '{"fixture":2}')
        (self.plugin/'server.mjs').write_text('invalid')
        self.invoke('-Action','Install',fail=True)
        self.assertFalse(self.calls())

    def test_install_check_update_remove(self):
        self.invoke('-Action','Install')
        self.assertTrue((self.dest/'server.mjs').exists())
        self.assertEqual(len(list(self.cli_home.glob('config.relay-*.toml.bak'))), 2)
        self.invoke('-Action','Check')
        self.invoke('-Action','Check',fail=True,DISABLE_MCP='1')
        (self.plugin/'panel/app.js').write_text('// revised')
        write_manifest(self.plugin)
        self.invoke('-Action','Update')
        for dest in [self.source, self.dest]:
            self.assertEqual((dest/'panel/app.js').read_text(),'// revised')
        backups = list(self.store.glob('runtime-backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual((backups[0]/'cache/panel/app.js').read_text(), '// fixture')
        self.invoke('-Action','RestoreRuntime','-Name',backups[0].name)
        for dest in [self.source, self.dest]:
            self.assertEqual((dest/'panel/app.js').read_text(),'// fixture')
        self.assertEqual(len(list(self.store.glob('runtime-backup-*'))), 2)
        self.invoke('-Action','RestoreRuntime','-Name','../outside',fail=True)
        self.invoke('-Action','Update')
        self.invoke('-Action','Remove')
        self.assertTrue((self.cli_home/'unregistered').exists())
        self.assertTrue((self.store/'inbox').is_dir())
        self.assertTrue((self.store/'jobs').is_dir())

    def test_update_previous_layout_and_restore_after_entry_removal(self):
        reg={'command':'node','args':['server.mjs'],'cwd':'.','startup_timeout_sec':30,'tool_timeout_sec':105}
        def set_registration():
            (self.plugin/'.mcp.json').write_text(json.dumps({'mcpServers':{'relay-workers-v2':reg}}))
            write_manifest(self.plugin)
        legacy=self.plugin/'demo.mjs'
        legacy.write_text('// legacy fixture')
        set_registration()
        self.invoke('-Action','Install')
        legacy.unlink()
        reg['tool_timeout_sec']=150
        (self.plugin/'.codex-plugin/plugin.json').write_text(json.dumps(dict(name='relay-workers',version=VERSION,description='新版文字')))
        set_registration()
        self.invoke('-Action','Update')
        backup=next(self.store.glob('runtime-backup-*'))
        for folder in (self.source,self.dest):
            self.assertFalse((folder/'demo.mjs').exists())
            self.assertEqual((folder/'SHA256SUMS').read_bytes(),(self.plugin/'SHA256SUMS').read_bytes())
        self.invoke('-Action','RestoreRuntime','-Name',backup.name)
        for folder in (self.source,self.dest):
            self.assertEqual((folder/'demo.mjs').read_text(),'// legacy fixture')
            self.assertEqual((folder/'SHA256SUMS').read_bytes(),(backup/'cache/SHA256SUMS').read_bytes())
        reg['args']=['other.mjs']
        set_registration()
        self.invoke('-Action','Update',fail=True)
        for folder in (self.source,self.dest):
            self.assertEqual((folder/'demo.mjs').read_text(),'// legacy fixture')

    def test_npm_cmd_launcher(self):
        (self.bin/'codex.exe').rename(self.bin/'codex.cmd')
        self.invoke('-Action','Install')
        self.assertTrue((self.dest/'server.mjs').exists())

    def test_failed_status_query_prevents_overwrite(self):
        self.invoke('-Action','Install',fail=True,LIST_FAILURE='1')
        self.assertFalse(self.market.exists())
        self.assertFalse(self.dest.exists())

    def test_foreign_directory_is_left_untouched(self):
        self.market.mkdir(parents=True)
        (self.market/'keep').write_text('unchanged')
        self.invoke('-Action','Install',fail=True)
        self.assertEqual((self.market/'keep').read_text(),'unchanged')
        self.assertFalse(self.dest.exists())
        self.invoke('-Action','Remove',fail=True)
        self.assertTrue(all(call[1] in ('list','get') for call in self.calls()))

    def test_checks_installed_source_and_effective_mcp_launch(self):
        self.invoke('-Action','Install',fail=True,MCP_CONFLICT='1')
        self.assertFalse(self.market.exists())
        self.assertFalse(self.dest.exists())
        self.invoke('-Action','Install')
        for launch in [{'args':['demo.mjs']},{'args':['server.mjs','other']},{'command':'other'},
                       {'cwd':str(self.source)},{'type':'streamable_http'}]:
            self.invoke('-Action','Check',fail=True,MCP_OVERRIDE=json.dumps(launch))
        (self.source/'panel/app.js').write_text('// different valid source')
        write_manifest(self.source)
        self.invoke('-Action','Check',fail=True)
        self.invoke('-Action','Update',fail=True,OTHER_MARKET='1')
        self.invoke('-Action','Remove',fail=True,OTHER_MARKET='1')
        self.assertFalse((self.cli_home/'unregistered').exists())
        self.assertEqual((self.source/'panel/app.js').read_text(),'// different valid source')

    def test_invalid_update_keeps_installed_runtime(self):
        self.invoke('-Action','Install')
        (self.plugin/'.mcp.json').write_text('{"mcpServers":{"replaced":{}}}')
        write_manifest(self.plugin)
        self.invoke('-Action','Update',fail=True)
        self.assertIn('relay-workers-v2', (self.dest/'.mcp.json').read_text())
        self.assertIn('relay-workers-v2', (self.source/'.mcp.json').read_text())
        (self.plugin/'unlisted-file').write_text('fixture')
        self.invoke('-Action','Update',fail=True)
        self.assertFalse((self.dest/'unlisted-file').exists())

    def test_setup_sandbox_delegates_once(self):
        self.invoke('-Action','SetupSandbox','-Groups','base')
        self.assertEqual(self.calls(), [
            ['--exec','wslpath','-u',str(self.plugin)],
            ['--exec','/bin/bash','/mnt/c/模拟 路径/plugins/relay-workers/sandbox/setup.sh','base']
        ])
        self.invoke('-Action','SetupSandbox','-Groups','dev',SETUP_FAILURE='1',fail=True)

    def test_wsl_distro_pinned_for_setup_or_rejected_before_wsl(self):
        for bad in ('-d', 'ubuntu/other','Ubuntu;extra','a'*128):
            self.assertIn('RELAY_WSL_DISTRO',self.invoke('-Action','SetupSandbox',RELAY_WSL_DISTRO=bad,fail=True))
        self.assertEqual(self.calls(),[])
        self.invoke('-Action','SetupSandbox','-Groups','base',RELAY_WSL_DISTRO=' Ubuntu Dev-24.04 ')
        self.assertEqual(self.calls(), [
            ['-d','Ubuntu Dev-24.04','--exec','wslpath','-u',str(self.plugin)],
            ['-d','Ubuntu Dev-24.04','--exec','/bin/bash','/mnt/c/模拟 路径/plugins/relay-workers/sandbox/setup.sh','base']
        ])

    def test_setup_reads_saved_distribution_and_honors_override(self):
        self.store.mkdir()
        location = self.store/'storage.json'
        location.write_text(json.dumps(dict(schema=1,revision=2,folder='',distro='RelayWorkers')))
        self.invoke('-Action','SetupSandbox','-Groups','base',EXPECTED_WSL_DISTRO='RelayWorkers')
        self.invoke('-Action','SetupSandbox','-Groups','base',RELAY_WSL_DISTRO='Ubuntu Alternate')
        self.assertEqual([args[:2] for args in self.calls()],
                         [['-d','RelayWorkers']]*2+[['-d','Ubuntu Alternate']]*2)
        location.write_text(json.dumps(dict(schema=1,revision=3,folder='',distro='-bad')))
        self.invoke('-Action','SetupSandbox','-Groups','base',fail=True)
        self.assertEqual(len(self.calls()),4)

    def test_live_workbench_and_management(self):
        if os.getenv('RELAY_TEST_RELEASE_ZIP') == '1':
            archive = ROOT/f'dist/Relay-Workers-{VERSION}.zip'
            checks = (archive.parent/'SHA256SUMS').read_text().splitlines()
            expected = {name:digest for digest,name in (line.split('  ',1) for line in checks)}
            self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(),expected[archive.name])
            target = self.root/'正式 解压目录'
            with zipfile.ZipFile(archive) as package:
                package.extractall(target)
            self.package = target/archive.stem
            self.plugin = self.package/'plugins/relay-workers'
            for old in ('plugins/relay-workers/demo.mjs','Try-Demo.ps1','本地演练.cmd','DEMO.md'):
                self.assertFalse((self.package/old).exists(),old)
        else:
            shutil.rmtree(self.plugin)
            shutil.copytree(Path(os.environ.get('RELAY_TEST_PLUGIN', ROOT/'dist/relay-workers')), self.plugin)
            (self.plugin/'demo.mjs').unlink(missing_ok=True)
            write_manifest(self.plugin)
        self.invoke('-Demo','-UrlOnly',script='Open-Workbench.ps1',fail=True)
        self.assertFalse(self.store.exists())
        address = self.invoke('-UrlOnly', script='Open-Workbench.ps1')
        url = urllib.parse.urlsplit(address)
        state = self.store/'desk.json'
        info = json.loads(state.read_text())
        self.assertEqual(url.hostname, '127.0.0.1')
        self.assertEqual(url.port, info['port'])
        self.assertEqual(url.path, '/w/'+info['instance']+'/')
        connection = http.client.HTTPConnection('127.0.0.1', url.port, timeout=5)
        connection.request('GET', url.path)
        response = connection.getresponse()
        cookie = response.getheader('Set-Cookie').split(';',1)[0]
        headers = {'Origin': 'http://'+url.netloc, 'Content-Type':'application/json','Cookie':cookie}
        try:
            self.assertIn('工作台',response.read().decode())
            self.assertFalse((self.local/'CodexWorkersV2-Demo').exists())
            self.assertFalse(self.calls())
        finally:
            connection.request('POST',url.path+'shutdown',b'{}',headers)
            self.assertEqual(json.loads(connection.getresponse().read()),{'ok':True})
            connection.close()
            for _ in range(50):
                if not state.exists():
                    break
                time.sleep(.05)
            self.assertFalse(state.exists())
        self.invoke('-Action','Install')
        self.invoke('-Action','Check')
        self.invoke('-Action','Configure')
        self.assertEqual((self.store/'profiles.json').read_bytes(),(self.plugin/'profiles.json').read_bytes())
        self.assertEqual((self.dest/'SHA256SUMS').read_bytes(),(self.plugin/'SHA256SUMS').read_bytes())
        self.invoke('-Action','Remove')


if __name__ == '__main__':
    unittest.main()
