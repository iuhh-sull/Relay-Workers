"""Run module maintenance against disposable packages and a fake installed market.

    python3 -B test/deployment/test_modules.py -v
"""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import unittest

import test_windows as common

ROOT = common.ROOT
NODE = common.NODE
PWSH = common.PWSH
HERE = Path(__file__).resolve().parent
MARKER = '.relay-owned'
MANAGER = 'module-manager.mjs'
SCRIPT = 'Maintain-Module.ps1'
PLUGIN = Path('plugins/relay-workers')


def save_json(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def seal(folder):
    common.write_manifest(folder/PLUGIN)
    seal_package(folder)


def fingerprint(folder):
    return {p.relative_to(folder).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in folder.rglob('*') if p.is_file()}


def seal_package(folder):
    hashes=fingerprint(folder)
    lines=[f'{digest}  {name}\n' for name,digest in sorted(hashes.items()) if name!='SHA256SUMS']
    (folder/'SHA256SUMS').write_text(''.join(lines),encoding='utf-8')


@unittest.skipUnless(PWSH and NODE and os.name == 'posix', '需要 Linux pwsh 7 和 Node.js 24')
class ModuleMaintenance(unittest.TestCase):
    maxDiff = 3200

    def setUp(self):
        fixture = common.WindowsDeployment()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        self.fix = fixture
        self.root = fixture.root
        self.package = fixture.package
        self.source = fixture.source
        self.cache = fixture.dest
        self.store = fixture.store
        self.env = fixture.env
        self.plugin = fixture.plugin
        # Test the same file set and module boundaries as the product.
        shutil.rmtree(self.plugin)
        shutil.copytree(Path(os.environ.get('RELAY_TEST_PLUGIN', ROOT/'dist/relay-workers')), self.plugin)
        # Exercise the shipping layout even when running from a developer build.
        for item in (self.plugin/'demo.mjs', self.package/'Try-Demo.ps1', self.package/'本地演练.cmd'):
            item.unlink(missing_ok=True)
        self.assertTrue((self.plugin/'modules.json').exists(), '先构建带有模块清单的独立包')
        seal(self.package)
        self.candidate = self.root/'新包'
        shutil.copytree(self.package,self.candidate)
        self.incoming = self.candidate/PLUGIN
        for module,key in [('panel','panel/app.js'),('client','client.mjs')]:
            value=self.incoming/key
            value.write_bytes(value.read_bytes()+b'\n// revised\n')
        info=json.loads((self.incoming/'modules.json').read_text())
        major, minor, patch = map(int, common.VERSION.split('.'))
        self.candidate_version = f'{major}.{minor}.{patch + 1}'
        for row in info['modules'].values():
            row['version']=self.candidate_version
        save_json(self.incoming/'modules.json',info)
        seal(self.candidate)
        self.env.update(PYTHONDONTWRITEBYTECODE='1')
        # One private account, no real plugin or host profile.
        fixture.market.mkdir(parents=True)
        (fixture.market/MARKER).touch()
        shutil.copytree(self.plugin,self.source)
        shutil.copytree(self.plugin,self.cache)
        self.expected=fingerprint(self.plugin)
        (self.store/'keep').write_text('unrelated tasks and settings')

    def run_node(self,*args,fail=False,package=None,env=None):
        cmd=[NODE,str((package or self.package)/MANAGER),*args,'--home',str(self.fix.cli_home)]
        p=subprocess.run(cmd,env={**self.env,**(env or {})},cwd=self.root,timeout=20,
                         text=True,capture_output=True)
        self.assertEqual(p.returncode!=0,fail,str(args)+'\n'+p.stdout+p.stderr)
        self.assertEqual((self.store/'keep').read_text(),'unrelated tasks and settings')
        self.assertEqual((self.fix.old/'unchanged').read_text(),'keep')
        return p.stderr if fail else json.loads(p.stdout)

    def run_ps(self,package,*args,fail=False):
        # Use the public PowerShell entry without injecting the paths into code.
        cmd=[PWSH,'-NoProfile','-NonInteractive','-Command',
             '$ErrorActionPreference="Stop"; $opts=ConvertFrom-Json $env:ARGS -AsHashtable; '
             '& $env:SCRIPT @opts | ConvertTo-Json -Depth 12']
        opts={args[i].removeprefix('-'):str(args[i+1]) for i in range(0,len(args),2)}
        p=subprocess.run(cmd,env={**self.env,'SCRIPT':str(package/SCRIPT),'ARGS':json.dumps(opts)},
                         cwd=self.root,timeout=20,capture_output=True,text=True)
        self.assertEqual(p.returncode!=0,fail,str(args)+'\n'+p.stdout+p.stderr)
        return p.stderr if fail else json.loads(p.stdout)

    def apply(self,module='panel',**opts):
        return self.run_node('update','--module',module,'--from',str(self.candidate),**opts)

    def same_as(self,expected):
        self.assertEqual(fingerprint(self.source),expected)
        self.assertEqual(fingerprint(self.cache),expected)

    def test_ps_checks_staging_composition_and_installed_validation(self):
        initial=self.run_ps(self.package,'-Action','Inspect')
        self.assertEqual(initial['core'],common.VERSION)
        self.assertEqual(initial['modules']['client']['files'],1)
        self.assertGreater(initial['modules']['panel']['files'],2)
        opts=['-Module','panel','-From',self.candidate]
        plan=self.run_ps(self.package,'-Action','Plan',*opts)
        self.assertEqual(set(plan['changed']),{'panel/app.js','modules.json','SHA256SUMS'})
        self.assertEqual(list(self.store.glob('module-backup-*')),[])
        self.same_as(self.expected)
        applied=self.run_ps(self.package,'-Action','Update',*opts)
        self.assertEqual(applied['next']['version'],self.candidate_version)
        self.assertEqual(applied['restart'],'workbench')
        effective=Path(applied['effective'])
        self.assertEqual(fingerprint(self.store/applied['backup']/'source'),self.expected)
        self.assertEqual(fingerprint(self.store/applied['backup']/'cache'),self.expected)
        self.same_as(fingerprint(effective/PLUGIN))
        current=self.run_ps(effective,'-Action','Check')
        self.assertTrue(current['packageMatches'])
        self.assertFalse(self.run_node('check')['packageMatches'])
        self.assertEqual(current['modules']['client'],initial['modules']['client'])
        self.assertNotEqual(current['modules']['panel']['sha256'],initial['modules']['panel']['sha256'])
        self.assertEqual(self.apply()['changed'],[])
        self.assertEqual(len(list(self.store.glob('module-backup-*'))),1)
        self.assertFalse(self.fix.calls())
        self.fix.invoke('-Action','Check',script=str(effective/'manage.ps1'))
        self.run_ps(effective,'-Action','Rollback','-Backup',applied['backup'])
        self.same_as(self.expected)
        self.fix.invoke('-Action','Check')

    def test_changing_both_then_rolling_back_one_preserves_other_and_backups(self):
        first=self.apply()
        second=self.apply('client')
        self.assertEqual(second['restart'],'restricted-client')
        self.same_as(fingerprint(self.incoming))
        self.assertFalse(self.fix.calls())
        self.fix.invoke('-Action','Check',script=str(self.candidate/'manage.ps1'))
        checks=self.fix.calls()
        restored=self.run_node('rollback','--backup',first['backup'])
        self.assertEqual(restored['module'],'panel')
        self.assertEqual((self.cache/'client.mjs').read_bytes(),(self.incoming/'client.mjs').read_bytes())
        self.assertEqual((self.cache/'panel/app.js').read_bytes(),(self.plugin/'panel/app.js').read_bytes())
        self.run_node('rollback','--backup',first['backup'],fail=True)
        self.run_node('rollback','--backup',second['backup'])
        self.same_as(self.expected)
        self.assertEqual(len(list(self.store.glob('module-backup-*'))),4)
        self.assertEqual(self.fix.calls(),checks)

    def test_incompatible_protocol_node_core_layout_and_registration_rejected(self):
        cfg=self.incoming/'modules.json'
        orig=json.loads(cfg.read_text())
        for change in ['protocol','core','node','registration','layout','syntax','notice']:
            with self.subTest(change=change):
                shutil.rmtree(self.incoming)
                shutil.copytree(self.plugin,self.incoming)
                info=json.loads(json.dumps(orig))
                if change=='protocol':
                    info['protocols']['panel']+=1
                    info['modules']['panel']['protocol']+=1
                elif change=='node':
                    info['nodeMin']=999
                elif change=='core':
                    info['modules']['panel']['requiresCore']='2.2.2'
                elif change=='registration':
                    p=self.incoming/'.mcp.json'
                    p.write_bytes(p.read_bytes()+b'\n')
                elif change=='layout':
                    (self.incoming/'panel/additional.js').write_text('1')
                elif change=='syntax':
                    (self.incoming/'panel/app.js').write_text('var =')
                elif change=='notice':
                    (self.incoming/'THIRD-PARTY.txt').write_text('different')
                save_json(cfg,info)
                seal(self.candidate)
                self.apply(fail=True)
                self.same_as(self.expected)
        self.assertEqual(len(list(self.store.glob('module-backup-*'))),0)

    def test_missing_ownership_and_corrupt_or_unexpected_files(self):
        marker=self.fix.market/MARKER
        marker.unlink()
        self.apply(fail=True)
        marker.touch()
        (self.incoming/'panel/app.js').write_text('unverified')
        self.apply(fail=True)
        # Even a refreshed top-level manifest cannot legitimize an invalid plugin.
        seal_package(self.candidate)
        self.apply(fail=True)
        seal(self.candidate)
        (self.candidate/'extra').write_text('unlisted')
        self.apply(fail=True)
        (self.candidate/'extra').unlink()
        (self.candidate/'sym').symlink_to(self.root)
        self.apply(fail=True)
        (self.candidate/'sym').unlink()
        os.link(self.incoming/'client.mjs',self.root/'other-name')
        self.apply(fail=True)
        self.same_as(self.expected)
        self.assertFalse(self.fix.calls())

    def test_partial_io_failure_reverts_both_copies(self):
        # Fail after the catalog was updated, while replacing the cache copy.
        hook=self.root/'simulated-io.mjs'
        hook.write_text("""import fs from 'node:fs';
const original=fs.renameSync;
let failed=false;
fs.renameSync=function(src,dst){
 if(!failed&&dst===process.env.TEST_DEST){
   failed=true;
   throw new Error('simulated IO error');
 }
 return original(src,dst);
};
""")
        failure=self.apply(fail=True,env={'NODE_OPTIONS':'--import='+hook.as_uri(),
                                          'TEST_DEST':str(self.cache/'modules.json')})
        self.assertIn('已校验回退',failure)
        self.same_as(self.expected)
        self.assertEqual(len(list(self.store.glob('module-backup-*'))),1)
        self.assertFalse(list(self.cache.parent.glob('.module-*.tmp')))
        self.apply()

    def test_interrupted_write_recovery_and_unrelated_change_protection(self):
        record=self.apply()
        backup=record['backup']
        self.run_node('recover','--backup','../'+backup,fail=True)
        shutil.copy2(self.plugin/'modules.json',self.source/'modules.json')
        self.run_node('check',fail=True)
        other=self.cache/'profiles.json'
        original=other.read_bytes()
        other.write_bytes(b'do not touch')
        self.run_node('recover','--backup',backup,fail=True)
        self.assertEqual(other.read_bytes(),b'do not touch')
        other.write_bytes(original)
        self.run_node('recover','--backup',backup)
        self.same_as(self.expected)
        self.run_node('recover','--backup',backup)
        self.same_as(self.expected)

    def test_malformed_backup_or_concurrent_writer_stops_update(self):
        with closing(sqlite3.connect(self.store/'module-maintenance.sqlite')) as lock, lock:
            lock.execute('BEGIN IMMEDIATE')
            self.assertIn('已有模块维护',self.apply(fail=True))
            self.same_as(self.expected)
        reply=self.apply()
        current=fingerprint(self.cache)
        (self.store/reply['backup']/'cache/client.mjs').write_text('damaged')
        self.run_node('rollback','--backup',reply['backup'],fail=True)
        self.same_as(current)
        self.assertFalse(self.fix.calls())

if __name__=='__main__':
    unittest.main()
