"""Exercise upgrades from pinned release fixtures in an isolated home."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import unittest
import zipfile
import test_windows as common

OLD = os.environ.get('RELAY_TEST_OLD_VERSION','2.4.0')
OLD_DIGEST = {
    '2.4.0': 'c9908fb0c099ae07486ba892b85f49901ba26adfc7d5a5c76884cddc03d41504',
    '2.4.1': '3f864f9f7b0a43e5f11ad64f4351fd56fe2b23ee66884fa6ab487547cd20f969',
    '2.5.0': 'da95e0e2344a420a8bb54c3bc23d3fd3687da7740c7716b62bcac7bad5142dbd',
    '2.6.0': '9467a788e0e03201e3e7cf3d325a4d6c4878f10a0e1ae88eb044dfd89b14711c',
}[OLD]
OLD_PACKAGE = common.ROOT/'dist'/f'Relay-Workers-{OLD}.zip'
CLI = common.ROOT/'development/tools/cli-rehearsal/usr/local/bin/codex'


@unittest.skipUnless(common.PWSH and common.NODE and os.name=='posix' and OLD_PACKAGE.exists(),
                     '需要 Linux PowerShell 7、Node.js 24 和已核对的旧版 ZIP')
class VersionSwitch(unittest.TestCase):
    def setUp(self):
        fix = common.WindowsDeployment()
        self.addCleanup(fix.doCleanups)
        fix.setUp()
        self.fix = fix
        self.assertEqual(hashlib.sha256(OLD_PACKAGE.read_bytes()).hexdigest(), OLD_DIGEST)
        with zipfile.ZipFile(OLD_PACKAGE) as old:
            old.extractall(fix.root)
        self.old = fix.root/OLD_PACKAGE.stem
        self.old_cache = fix.dest.parent/OLD
        shutil.rmtree(fix.plugin)
        shutil.copytree(Path(os.getenv('RELAY_TEST_PLUGIN',common.ROOT/'dist/relay-workers')),fix.plugin)
        for title,action in [('一键升级','Upgrade'),('一键回退','Rollback')]:
            self.assertIn(f'"%~dp0manage.ps1" -Action {action}',(fix.package/(title+'.cmd')).read_text())

    def install(self):
        f=self.fix
        f.invoke('-Action','Install',script=str(self.old/'manage.ps1'))
        (f.store/'jobs/fixture').write_text('unchanged')
        (f.store/'profiles.json').write_text('{"fixture":true}')
        self.assert_version(OLD)

    def assert_version(self,version):
        f=self.fix
        src=self.old/'plugins/relay-workers' if version==OLD else f.plugin
        self.assertEqual([p.name for p in f.dest.parent.iterdir()],[version])
        for root in [f.source, f.dest.parent/version]:
            self.assertEqual((root/'SHA256SUMS').read_bytes(),(src/'SHA256SUMS').read_bytes())
        self.assertEqual((f.store/'jobs/fixture').read_text(),'unchanged')
        self.assertEqual((f.store/'profiles.json').read_text(),'{"fixture":true}')

    @unittest.skipUnless(CLI.is_file(), '需要本地官方 CLI 演练副本')
    def test_real_cli_install_upgrade_and_rollback(self):
        f=self.fix
        (f.bin/'codex.exe').unlink()
        (f.bin/'codex.exe').symlink_to(CLI)
        self.install()
        f.invoke('-Action','Upgrade')
        self.assert_version(common.VERSION)
        f.invoke('-Action','Check')
        backups=list(f.store.glob(f'version-backup-{OLD}-*'))
        self.assertEqual(len(backups),1)
        for tag in ('cache','source'):
            self.assertEqual((backups[0]/tag/'SHA256SUMS').read_bytes(),
                             (self.old/'plugins/relay-workers/SHA256SUMS').read_bytes())
        f.invoke('-Action','Rollback')
        self.assert_version(OLD)
        f.invoke('-Action','Check',script=str(self.old/'manage.ps1'))
        self.assertEqual(len(list(f.store.glob(f'version-backup-{common.VERSION}-*'))),1)
        f.invoke('-Action','Remove',script=str(self.old/'manage.ps1'))
        self.assertEqual((f.store/'jobs/fixture').read_text(),'unchanged')
        self.assertEqual((f.store/'profiles.json').read_text(),'{"fixture":true}')
        # Unregistering leaves the owned market behind. Installing from a
        # fresh package must keep the old files and the user's job data.
        f.invoke('-Action','Install')
        f.invoke('-Action','Check')
        self.assert_version(common.VERSION)
        self.assertTrue(list(f.store.glob('relay-local-v2-backup-*')))
        f.invoke('-Action','Remove')
        self.assertEqual((f.store/'jobs/fixture').read_text(),'unchanged')
        self.assertEqual((f.store/'profiles.json').read_text(),'{"fixture":true}')

    def test_rollback_requires_data_review_after_database_change(self):
        f=self.fix
        self.install()
        data=f.store/'relay.sqlite'
        data.write_bytes(b'fixture-only')
        f.invoke('-Action','Upgrade')
        wal=f.store/'relay.sqlite-wal'
        wal.write_bytes(b'new-layer-fixture')
        self.assertIn('ConfirmDataBackup', f.invoke('-Action','Rollback',fail=True))
        self.assert_version(common.VERSION)
        f.invoke('-Action','Rollback','-ConfirmDataBackup')
        self.assert_version(OLD)
        self.assertEqual(data.read_bytes(),b'fixture-only')
        self.assertEqual(wal.read_bytes(),b'new-layer-fixture')

    def test_moved_data_requires_review_and_remove_keeps_data(self):
        f=self.fix
        self.install()
        marker=f.store/'.relay-storage-moved'
        marker.write_text('storage.json\n')
        f.invoke('-Action','Upgrade')
        self.assertIn('ConfirmDataBackup',f.invoke('-Action','Rollback',fail=True))
        self.assert_version(common.VERSION)
        f.invoke('-Action','Remove')
        self.assertTrue((f.cli_home/'disabled').is_file())
        self.assertTrue((f.cli_home/'unregistered').is_file())
        self.assertEqual(marker.read_text(),'storage.json\n')
        self.assertEqual((f.store/'jobs/fixture').read_text(),'unchanged')
        self.assertEqual((f.store/'profiles.json').read_text(),'{"fixture":true}')
        self.assertEqual(len(list(f.store.glob(f'version-backup-{OLD}-*/complete.json'))),1)

    def test_failed_activation_restores_market_and_cli_cache(self):
        f=self.fix
        self.install()
        failure=f.invoke('-Action','Upgrade',FAIL_ADD_AFTER_COPY=common.VERSION,fail=True)
        self.assertIn('已恢复并校验',failure)
        self.assert_version(OLD)
        self.assertFalse(list(f.store.glob('version-backup-*/complete.json')))
        self.assertFalse(any(call[1]=='remove' for call in f.calls()))

    def test_rejects_conflicting_mcp_active_desk_and_damaged_backup(self):
        f=self.fix
        self.install()
        f.invoke('-Action','Upgrade',MCP_OVERRIDE=json.dumps({'cwd':str(f.source)}),fail=True)
        desk=f.store/'desk.json'
        desk.write_text(json.dumps(dict(pid=os.getpid(),entry=str(self.old_cache/'server.mjs'))))
        self.assertIn('工作台仍在运行', f.invoke('-Action','Upgrade',fail=True))
        desk.unlink()
        self.assert_version(OLD)
        self.assertFalse(list(f.store.glob('version-backup-*')))
        f.invoke('-Action','Upgrade')
        self.assert_version(common.VERSION)
        backup=next(f.store.glob(f'version-backup-{OLD}-*'))
        (backup/'cache/client.mjs').write_text('damaged')
        f.invoke('-Action','Rollback',fail=True)
        self.assert_version(common.VERSION)
        self.assertEqual(len(list(f.store.glob('version-backup-*'))),1)


if __name__=='__main__':
    unittest.main()
