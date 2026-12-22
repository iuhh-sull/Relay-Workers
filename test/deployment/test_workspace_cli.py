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

    def test_sync_refresh_keeps_edits_links_deletions_and_duplicate_delivery(self):
        name = 'src/probe.py'
        path = self.root / name
        self.put(name, b'old')
        update = dict(op='sync_put', name=name, data=encoded(b'refreshed'),
                      previous_sha256=hashlib.sha256(b'old').hexdigest(),
                      sha256=hashlib.sha256(b'refreshed').hexdigest())
        self.assertTrue(self.box.dispatch(update)['refreshed'])
        self.assertTrue(self.box.dispatch(update)['identical'])
        path.write_bytes(b'edited locally')
        self.assertTrue(self.box.dispatch(update)['conflict'])
        self.assertEqual(path.read_bytes(), b'edited locally')
        path.unlink()
        self.assertTrue(self.box.dispatch(update)['conflict'])
        self.assertFalse(path.exists())
        other = self.root / 'other'
        other.write_bytes(b'old')
        os.link(other, path)
        self.assertTrue(self.box.dispatch(update)['conflict'])
        self.assertEqual(other.read_bytes(), b'old')

    def delta(self, old, new, prefix, suffix):
        return dict(op='sync_delta', name='src/probe.py', checkpoint_id='refreshed',
                    previous_sha256=hashlib.sha256(old).hexdigest(), sha256=hashlib.sha256(new).hexdigest(),
                    size=len(new), prefix_bytes=prefix, suffix_bytes=suffix,
                    data=encoded(new[prefix:len(new)-suffix]))

    def test_sync_delta_refresh_and_replay(self):
        old = b'head\r\n' + '🌷'.encode() + b'tail'
        new = b'head\r\n' + '🌱'.encode() + b'tail'
        cases = [(old, new, 9, 4), (b'abc', b'abxc', 2, 1), (b'abc', b'ac', 1, 1),
                 (b'', b'insert', 0, 0), (b'gone', b'', 0, 0),
                 (b'A'*1048576, b'A'*1048575+b'B', 1048575, 0)]
        for old, new, prefix, suffix in cases:
            with self.subTest(size=len(new)):
                q = self.delta(old, new, prefix, suffix)
                self.put(q['name'], old)
                path = self.root / q['name']
                self.assertEqual(self.box.dispatch(q), dict(ok=True, refreshed=True, next=len(new)))
                self.assertEqual(path.read_bytes(), new)
                current = self.box.staged_identity(path.stat())
                self.assertEqual(self.box.staged_files[q['name']], ('refreshed', current))
                with patch.object(self.box, 'publish_sync', side_effect=AssertionError('replayed')):
                    self.assertEqual(self.box.dispatch(q), dict(ok=True, identical=True, next=len(new)))
                self.assertEqual(self.box.staged_identity(path.stat()), current)

    def test_sync_delta_invalid_fields_and_digests_never_publish(self):
        q = self.delta(b'abc', b'axc', 1, 1)
        self.put(q['name'], b'abc')
        path = self.root / q['name']
        initial = self.box.staged_identity(path.stat())
        bad = [{k: v for k, v in q.items() if k != key} for key in q if key != 'op']
        for k in ('prefix_bytes', 'suffix_bytes', 'size'):
            bad.extend(dict(q, **{k: v}) for v in (-1, True, 0.0, None, 1048577))
        bad.extend([dict(q, data=s) for s in ('*', '', 'eB==', 'eA=', 'eA===', None)])
        bad.extend([dict(q, previous_sha256='bad'), dict(q, checkpoint_id=''), dict(q, checkpoint_id=None),
                    dict(q, name='../probe'), dict(q, name='./src/probe.py'), dict(q, extra=True),
                    dict(q, sha256='f'*64), dict(q, prefix_bytes=3, data=''),
                    self.delta(b'abc', b'abcd', 2, 2)])
        for item in bad:
            with self.subTest(keys=list(item)):
                with self.assertRaises(ValueError):
                    self.box.dispatch(item)
                self.assertEqual(self.box.staged_identity(path.stat()), initial)
        self.assertEqual(path.read_bytes(), b'abc')
        self.assertIsNone(self.box.sync_pending)

    def test_sync_delta_conflict_and_publication_race(self):
        q = self.delta(b'old', b'new', 0, 0)
        path = self.root / q['name']
        other = self.root / 'other'
        other.write_bytes(b'old')
        self.assertTrue(self.box.dispatch(q)['conflict'])
        self.assertFalse(path.parent.exists())
        self.put(q['name'], b'edited')
        self.assertTrue(self.box.dispatch(q)['conflict'])
        self.assertEqual(path.read_bytes(), b'edited')
        for link in (os.link, os.symlink):
            path.unlink()
            link(other, path)
            self.assertTrue(self.box.dispatch(q)['conflict'])
            self.assertEqual(other.read_bytes(), b'old')
        path.unlink()
        path.write_bytes(b'A'*1048577)
        self.assertTrue(self.box.dispatch(q)['conflict'])
        path.write_bytes(b'old')
        publish = self.box.publish_sync
        def replace(*args):
            os.replace(other, path)
            return publish(*args)
        with patch.object(self.box, 'publish_sync', side_effect=replace):
            self.assertTrue(self.box.dispatch(q)['conflict'])
        self.assertEqual(path.read_bytes(), b'old')
        with patch.object(os, 'replace', side_effect=OSError('interrupted')):
            self.assertTrue(self.box.dispatch(q)['conflict'])
        self.assertEqual(path.read_bytes(), b'old')
        self.assertEqual(list(path.parent.iterdir()), [path])
        self.assertIsNone(self.box.sync_pending)
        self.assertTrue(self.box.dispatch(q)['refreshed'])

    def ranges(self, old, new, copies, literals):
        q = self.delta(old, new, 0, 0)
        del q['prefix_bytes'], q['suffix_bytes']
        return dict(q, copies=copies, data=encoded(literals))

    def test_sync_delta_ranges_insert_delete_and_replay(self):
        for old, new, copies, literals in [
                (b'0123456789', b'^12X45END', [[1, 1, 2], [4, 4, 2]], b'^XEND'),
                (b'abcd', b'ab++cd!', [[0, 0, 2], [2, 4, 2]], b'++!'),
                (b'abcdefghij', b'ij', [[8, 0, 2]], b''),
                (b'0123456789', b'0459', [[0, 0, 1], [4, 1, 2], [9, 3, 1]], b''),
                (b'ab'*64, b'ac'*64, [[i, i, 1] for i in range(0, 128, 2)], b'c'*64)]:
            with self.subTest(size=len(new)):
                q = self.ranges(old, new, copies, literals)
                self.put(q['name'], old)
                path = self.root / q['name']
                self.assertTrue(self.box.dispatch(q)['refreshed'])
                self.assertEqual(path.read_bytes(), new)
                current = self.box.staged_identity(path.stat())
                self.assertEqual(self.box.staged_files[q['name']], ('refreshed', current))
                with patch.object(self.box, 'publish_sync', side_effect=AssertionError('replayed')):
                    self.assertTrue(self.box.dispatch(q)['identical'])
                self.assertEqual(self.box.staged_identity(path.stat()), current)
                if literals:
                    with self.assertRaises(ValueError):
                        self.box.dispatch(dict(q, data=encoded(b'?'*len(literals))))

    def test_sync_delta_ranges_reject_invalid_and_changed_base(self):
        q = self.ranges(b'abcd', b'aXcY', [[0, 0, 1], [2, 2, 1]], b'XY')
        self.put(q['name'], b'abcd')
        path = self.root / q['name']
        original = self.box.staged_identity(path.stat())
        bad = [dict(q, copies=rows) for rows in (
            None, [], '[]', [None], [[0, 0]], [[0, 0, 1, 1]], [[-1, 0, 2]], [[0, -1, 2]],
            [[0, 0, 0]], [[0, 0, -1]], [[0, 0, True]], [[0.0, 0, 2]], [[0, False, 2]],
            [[0, 3, 2]], [[3, 0, 2]], [[1048576, 0, 2]], [[0, 0, 1], [0, 1, 1]],
            [[0, 0, 1], [1, 0, 1]], [[3, 0, 1], [0, 1, 1]], [[0, 3, 1], [1, 0, 1]])]
        bad.extend([dict(q, prefix_bytes=0), dict(q, suffix_bytes=0),
                    dict(q, data=encoded(b'X')), dict(q, data=encoded(b'XYZ')),
                    dict(q, data=encoded(b'YX')), dict(q, size=1048577),
                    dict(q, size=65, copies=[[i, i, 1] for i in range(65)], data='')])
        for item in bad:
            with self.assertRaises(ValueError):
                self.box.dispatch(item)
            self.assertEqual(self.box.staged_identity(path.stat()), original)
        path.write_bytes(b'user')
        self.assertTrue(self.box.dispatch(q)['conflict'])
        self.assertEqual(path.read_bytes(), b'user')
        path.unlink()
        self.assertTrue(self.box.dispatch(q)['conflict'])
        self.assertFalse(path.exists())

    def sparse_delta(self, old, new):
        import zlib
        self.assertEqual(len(old), len(new))
        mask = bytes(a ^ b for a, b in zip(old, new))
        return dict(op='sync_delta', name='src/probe.py', checkpoint_id='sparse',
                    previous_sha256=hashlib.sha256(old).hexdigest(), sha256=hashlib.sha256(new).hexdigest(),
                    size=len(new), xor_zlib=1, data=encoded(zlib.compress(mask)))

    @unittest.skipUnless(importlib.util.find_spec('zlib'), 'optional zlib')
    def test_sync_delta_sparse_refresh_and_reverse_replay(self):
        old = bytes(range(256)) * 4096
        new = bytearray(old)
        new[::64] = b'!' * (len(old) // 64)
        q = self.sparse_delta(old, new)
        self.assertLess(len(q['data']), len(new) // 100)
        self.put(q['name'], old)
        path = self.root / q['name']
        self.assertEqual(self.box.dispatch(q), dict(ok=True, refreshed=True, next=len(new)))
        self.assertEqual(path.read_bytes(), new)
        current = self.box.staged_identity(path.stat())
        self.assertEqual(self.box.staged_files[q['name']], ('sparse', current))
        with patch.object(self.box, 'publish_sync', side_effect=AssertionError('replayed')):
            self.assertEqual(self.box.dispatch(q), dict(ok=True, identical=True, next=len(new)))
            invalid = self.sparse_delta(new, new)
            for bad in (dict(q, previous_sha256='0' * 64), dict(q, data=invalid['data'])):
                with self.assertRaises(ValueError):
                    self.box.dispatch(bad)
        self.assertEqual(self.box.staged_identity(path.stat()), current)
        path.write_bytes(b'user')
        self.assertTrue(self.box.dispatch(q)['conflict'])
        self.assertEqual(path.read_bytes(), b'user')

    @unittest.skipUnless(importlib.util.find_spec('zlib'), 'optional zlib')
    def test_sync_delta_sparse_invalid_and_unavailable(self):
        import zlib
        q = self.sparse_delta(b'abcd', b'aXcY')
        self.put(q['name'], b'abcd')
        path = self.root / q['name']
        original = self.box.staged_identity(path.stat())
        packed = base64.b64decode(q['data'])
        bad = [dict(q, xor_zlib=x) for x in (None, 0, True, 1.0, '1', 2)]
        bad.extend([dict(q, copies=[]), dict(q, prefix_bytes=0), dict(q, suffix_bytes=0),
                    dict(q, size=1048577), dict(q, data=None), dict(q, data=q['data'] + '\n'),
                    dict(q, sha256='0' * 64), dict(q, size=3, data=encoded(zlib.compress(b'abc')))])
        for raw in (b'', packed[:-1], packed+b'!', packed+packed, packed[2:-4], b'bad',
                    zlib.compress(b'123'), zlib.compress(b'12345'), zlib.compress(bytes(2**21)),
                    bytes(1048577), bytes(1048579)):
            bad.append(dict(q, data=encoded(raw)))
        for item in bad:
            with self.assertRaises(ValueError):
                self.box.dispatch(item)
        with patch.object(self.box, 'zlib', None):
            with self.assertRaises(ValueError):
                self.box.dispatch(q)
        self.assertEqual(self.box.staged_identity(path.stat()), original)
        self.assertEqual(path.read_bytes(), b'abcd')
        empty = self.sparse_delta(b'', b'')
        path.write_bytes(b'')
        self.assertEqual(self.box.dispatch(empty), dict(ok=True, identical=True, next=0))
        with self.assertRaises(ValueError):
            self.box.dispatch(dict(empty, data=encoded(zlib.compress(bytes(2**21)))))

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
