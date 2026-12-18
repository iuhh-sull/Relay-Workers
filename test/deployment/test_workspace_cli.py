"""Linux workspace tools in a temporary copy, with real command isolation."""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
RUNTIME = HERE.parents[1] / 'release/runtime/sandbox'


def encoded(data):
    return base64.b64encode(data).decode()


class WorkspaceCLI(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('bridge', RUNTIME / 'bridge.py')
        self.box = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.box)
        tmp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(tmp.cleanup)
        self.root = self.box.root = Path(tmp.name)
        self.box.PRIVATE_LOOPBACK = self.box.PACKAGES = False
        self.box.WORKSPACE_CLI = True

    def execute(self, command, **options):
        reply = self.box.run(command, 15, **options)
        self.assertTrue(reply['isolated'], reply)
        self.assertEqual(reply['code'], 0, reply)
        return reply['stdout'].strip()

    def put(self, name, data):
        self.box.dispatch(dict(op='put', name=name, data=encoded(data)))

    def test_abi3_keeps_local_tools_and_closes_both_download_routes(self):
        for abi, registry_only in ((4, True), (3, False), (2, True), (3, True)):
            self.box.PRIVATE_LOOPBACK = self.box.PACKAGES = True
            with patch.dict(os.environ, RELAY_REGISTRY_ONLY=str(int(registry_only)),
                            RELAY_PRIVATE_LOOPBACK='1', RELAY_PACKAGES='1'), \
                    patch.object(self.box, 'landlock_abi', return_value=abi):
                self.box.configure_downloads()
                fallback = abi == 3 and registry_only
                self.assertEqual(self.box.PACKAGES, not fallback)
                self.assertEqual(self.box.PRIVATE_LOOPBACK, not fallback)
                self.assertEqual(os.environ['RELAY_PACKAGES'], str(int(not fallback)))
                self.assertEqual(os.environ['RELAY_PRIVATE_LOOPBACK'], str(int(not fallback)))
                self.assertEqual(self.box.PACKAGE_REASON, 'landlock' if fallback else None)
        self.put('bin/offline-tool', b'#!/bin/sh\necho offline\n')
        self.assertEqual(self.execute('test -z "$RELAY_REGISTRY_URL" && offline-tool'), 'offline')

    def test_tools_execute_after_staging_creation_and_edit_only_when_enabled(self):
        script = b'#!/bin/sh\necho original\n'
        self.put('bin/native-probe', Path('/usr/bin/true').read_bytes())
        self.put('tools/bin/project-probe', script)
        self.put('bin/data', b'echo data\n')
        self.assertEqual(self.execute('native-probe && project-probe', cwd='tools'), 'original')
        self.box.edit_copy('tools/bin/project-probe', 'original', 'edited')
        self.box.write_copy('bin/new-probe', b'#!/bin/sh\necho created\n')
        self.assertEqual(self.execute('project-probe && new-probe'), 'edited\ncreated')
        self.assertEqual(stat.S_IMODE((self.root / 'bin/native-probe').stat().st_mode), 0o700)
        self.assertFalse(os.access(self.root / 'bin/data', os.X_OK))
        self.box.write_copy('bin/new-probe', b'plain data')
        self.assertFalse(os.access(self.root / 'bin/new-probe', os.X_OK))
        self.box.WORKSPACE_CLI = False
        self.put('bin/restricted', script)
        self.assertFalse(os.access(self.root / 'bin/restricted', os.X_OK))
        self.execute('! command -v project-probe && ! command -v native-probe')

    def test_block_clone_and_sync_match_bytes_before_checkpoint(self):
        size = 2 * 1024**2
        data = b'#!/bin/sh\necho transferred\nexit 0\n' + b'#' * size
        digest = hashlib.sha256(data).hexdigest()
        request = dict(op='put_block', name='bin/source-probe', size=len(data), checkpoint_id='checkpoint')
        self.box.dispatch(dict(request, offset=0, data=encoded(data[:size])))
        self.assertFalse(os.access(self.root / request['name'], os.X_OK))
        self.box.dispatch(dict(request, offset=size, data=encoded(data[size:])))
        self.box.dispatch(dict(request, name='bin/clone-probe', clone_from=request['name'], sha256=digest))
        live = b'#!/bin/sh\necho live\n'
        self.box.dispatch(dict(op='sync_put', name='tools/bin/live-probe', checkpoint_id='checkpoint',
                               data=encoded(live), sha256=hashlib.sha256(live).hexdigest()))
        self.assertEqual(self.execute('source-probe && clone-probe && live-probe'),
                         'transferred\ntransferred\nlive')
        self.assertEqual(self.box.copy_digest('bin/clone-probe', len(data)), digest)
        self.assertEqual(len(self.box.staged_files), 3)
        for name, (_, identity) in self.box.staged_files.items():
            self.assertEqual(identity, self.box.staged_identity((self.root / name).stat()))

    def test_incomplete_venv_falls_back_and_valid_venv_activates(self):
        self.put('tools/bin/venv-probe', b'#!/bin/sh\necho project\n')
        self.execute('mkdir -p .venv/bin && touch .venv/bin/python && cp tools/bin/venv-probe .venv/bin/venv-probe')
        self.assertEqual(self.execute('test -z "$VIRTUAL_ENV" && command -v venv-probe'),
                         str(self.root / 'tools/bin/venv-probe'))
        self.execute('python3 -m venv --clear --without-pip .venv')
        self.assertEqual(self.execute('python -c "import sys; print(sys.prefix)"'), str(self.root / '.venv'))
        self.assertEqual(self.execute('echo "$VIRTUAL_ENV"'), str(self.root / '.venv'))

    def test_npm_offline_local_bin_survives_next_command(self):
        # Some Linux test environments ship npm outside the image PATH.
        # Stage only the supplied npm distribution, never a host PATH or HOME.
        if not Path('/usr/bin/npm').is_file() and not Path('/usr/local/bin/npm').is_file():
            package = os.environ.get('RELAY_TEST_NPM_CLI')
            if not package:
                self.skipTest('No image npm. Set RELAY_TEST_NPM_CLI to a standalone npm-cli.js')
            npm = Path(package).resolve(strict=True)
            self.assertEqual(npm.name, 'npm-cli.js')
            local = self.root / '.relay-home/npm'
            for folder in ('bin', 'lib', 'node_modules'):
                shutil.copytree(npm.parent.parent / folder, local / folder, symlinks=True)
            shutil.copy(npm.parent.parent / 'package.json', local)
            self.put('tools/bin/npm', b'#!/bin/sh\nexec node "$HOME/npm/bin/npm-cli.js" "$@"\n')
        self.put('package.json', b'{"name":"workspace","version":"1.0.0"}')
        self.put('dep/package.json', json.dumps(dict(name='local-example', version='1.0.0',
                                                     bin={'npm-probe':'cli.js'})).encode())
        self.put('dep/cli.js', b'#!/usr/bin/env node\nconsole.log("node tool ok")\n')
        self.execute('npm install --offline --no-audit --no-fund --ignore-scripts ./dep')
        self.assertEqual(self.execute('npm-probe'), 'node tool ok')
        inventory = self.box.list_copy()
        self.assertEqual(inventory['omitted'], 0)
        self.assertFalse(any('.relay-home' in name or 'node_modules' in name
                             for name, size in inventory['files']))


if __name__ == '__main__':
    unittest.main()
