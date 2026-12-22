"""Offline checks for the public release. Run after npm run package."""
import json
import runpy
import sys
import tempfile
from pathlib import Path
import unittest
import test_windows as common

ROOT = common.ROOT
sys.path.insert(0, str(ROOT / 'test/demo'))
from verify import sums, verify_archive
sys.path.pop(0)


class ReleaseManifest(unittest.TestCase):
    def test_incomplete_or_changed_runtime_is_rejected_even_with_updated_hashes(self):
        tool = runpy.run_path(str(ROOT / 'release/package.py'))
        plugin = ROOT / 'dist/relay-workers'
        runtime = tool['verified'](plugin, plugin / 'SHA256SUMS')
        validate = tool['validate_runtime']
        validate(runtime)
        for name in ('sandbox/command.py', 'panel/fit.js', 'client.mjs', 'modules.json'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                validate({k: v for k, v in runtime.items() if k != name})
        with self.assertRaises(ValueError):
            validate({**runtime, 'unexpected.txt': b'extra'})
        mcp = json.loads(runtime['.mcp.json'])
        mcp['mcpServers']['relay-workers-v2']['args'] = ['demo.mjs']
        with self.assertRaises(ValueError):
            validate({**runtime, '.mcp.json': json.dumps(mcp).encode()})
        modules = json.loads(runtime['modules.json'])
        modules['modules']['panel']['protocol'] += 1
        with self.assertRaises(ValueError):
            validate({**runtime, 'modules.json': json.dumps(modules).encode()})

    def test_manifest_names_must_be_unique_regular_files(self):
        tool = runpy.run_path(str(ROOT / 'release/package.py'))
        with tempfile.TemporaryDirectory(dir=common.HERE) as tmp:
            folder = Path(tmp)
            manifest = folder / 'SHA256SUMS'
            data = b'item'
            (folder / 'file').write_bytes(data)
            (folder / 'File').write_bytes(data)
            for name in ('File', 'dir/../file', str(folder / 'file'), 'dir\\file', 'dir:file'):
                manifest.write_bytes(tool['sums']({'file': data, name: data}))
                with self.subTest(name=name), self.assertRaises(ValueError):
                    tool['verified'](folder, manifest)

    def test_public_release(self):
        version = json.loads((ROOT / 'package.json').read_text())['version']
        dist = ROOT / 'dist'
        checksums = sums((dist / 'SHA256SUMS').read_bytes())
        name = f'Relay-Workers-{version}.zip'
        self.assertEqual(set(checksums), {name})
        with tempfile.TemporaryDirectory() as folder:
            package = verify_archive(Path(folder), dist / name, checksums[name])
            self.assertTrue((package / '.agents/plugins/marketplace.json').is_file())
            for entry in ('一键安装.cmd', 'Install-Relay.ps1', '一键升级.cmd', '一键回退.cmd',
                          'Switch-RelayVersion.ps1', 'COMPUTE.md', 'IMAGES.md', 'RENDER.md'):
                self.assertTrue((package / entry).is_file(), entry)
            self.assertEqual((package / 'LICENSE').read_bytes(), (ROOT / 'LICENSE').read_bytes())
            plugin = package / 'plugins/relay-workers'
            notices = (plugin/'THIRD-PARTY.txt').read_text(encoding='utf-8').splitlines()
            locked = json.loads((ROOT/'package-lock.json').read_text(encoding='utf-8'))['packages']
            for entry, meta in locked.items():
                if entry and not meta.get('dev') and not meta.get('optional'):
                    name = entry.removeprefix('node_modules/')
                    self.assertTrue(name in notices, f'Missing runtime notice for {name}')
            self.assertEqual(json.loads((plugin / '.codex-plugin/plugin.json').read_text())['version'], version)
            self.assertEqual(json.loads((plugin / 'profiles.json').read_text())['providers'], {})
            skill = 'skills/relay-workers/SKILL.md'
            self.assertEqual((plugin / skill).read_bytes(), (ROOT / 'plugins/relay-workers' / skill).read_bytes())


if __name__ == '__main__':
    unittest.main()
