"""Double-click entry under Linux PowerShell with a disposable Codex and WSL."""
import json
import os
import unittest
import test_windows as common


@unittest.skipUnless(common.PWSH and common.NODE and os.name == 'posix', '需要 Linux PowerShell 7 与 Node.js 24')
class InstallEntry(unittest.TestCase):
    def setUp(self):
        f = self.fixture = common.WindowsDeployment()
        self.addCleanup(f.doCleanups)
        f.setUp()
        self.assertIn('"%~dp0Install-Relay.ps1"', (f.package/'一键安装.cmd').read_text())
        self.opened = f.home/'opened'
        self.image = f.home/'.local/share/relay-workers-v2/current'
        # Keep the workbench URL and installed-entry checks, without a browser.
        launcher = f.package/'Open-Workbench.ps1'
        launcher.write_text(launcher.read_text().replace('Start-Process -FilePath $url',
                            "Add-Content -LiteralPath (Join-Path $env:HOME 'opened') -Value $url"))
        sandbox = f.plugin/'sandbox'
        sandbox.mkdir()
        (sandbox/'images.py').write_text("""
def resolve(base, name):
    assert name == 'default'
    return base/'current'
def cli_version(image):
    return 'fixture'
def check_image(image, version):
    assert version == 'fixture' and image.read_text() == 'ok'
installer = {'check_image': check_image}
""")
        common.write_manifest(f.plugin)
        f.env['FIXTURE_SANDBOX'] = str(sandbox)
        # Execute the actual read-only probe against a temporary HOME.
        common.write_exe(f.bin/'wsl.exe', common.FAKE_WSL.replace('else: sys.exit(19)', """
 assert args[-1]=='base'
 current=Path.home()/'.local/share/relay-workers-v2/current'
 current.parent.mkdir(parents=True)
 current.write_text('ok')
elif args[:5]==['--exec','/usr/bin/python3','-I','-B','-c']:
 assert args[6]=='/mnt/c/模拟 路径/plugins/relay-workers/sandbox/images.py'
 os.execv('/usr/bin/python3',args[1:6]+[os.environ['FIXTURE_SANDBOX']+'/images.py'])
else: sys.exit(19)
"""))

    def test_install_then_reuse_and_keep_broken_image(self):
        f = self.fixture
        f.store.mkdir()
        (f.store/'storage.json').write_text(json.dumps(dict(schema=1,distro='Ubuntu Dev')))
        f.env['EXPECTED_WSL_DISTRO'] = 'Ubuntu Dev'
        f.invoke(script='Install-Relay.ps1')
        self.assertTrue((f.dest/'server.mjs').is_file())
        self.assertIn('复用', f.invoke(script='Install-Relay.ps1'))
        self.image.write_text('broken')
        self.assertIn('未重建镜像', f.invoke(script='Install-Relay.ps1', fail=True))
        self.assertEqual(self.image.read_text(), 'broken')
        self.assertEqual(self.opened.read_text().splitlines(), [common.URL]*2)
        self.assertEqual(sum('/bin/bash' in args for args in f.calls()), 1)
        self.assertEqual(sum(args[:2]==['plugin','add'] for args in f.calls()), 1)

    def test_old_plugin_stops_before_any_changes(self):
        f = self.fixture
        old = f.dest.parent/'2.3.1'
        old.mkdir(parents=True)
        (old/'keep').write_text('untouched')
        self.assertIn('一键升级.cmd', f.invoke(script='Install-Relay.ps1', fail=True))
        self.assertEqual((old/'keep').read_text(), 'untouched')
        self.assertFalse(self.opened.exists())
        self.assertEqual(f.calls(), [])


if __name__ == '__main__':
    unittest.main()
