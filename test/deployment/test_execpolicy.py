"""Read-only execpolicy bridge against the project's pinned, offline Linux CLI."""
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SCRIPT = (Path(os.environ['RELAY_TEST_PLUGIN']) / 'sandbox' if 'RELAY_TEST_PLUGIN' in os.environ
          else ROOT / 'release/runtime/sandbox') / 'bridge.py'
spec = importlib.util.spec_from_file_location('bridge', SCRIPT)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
CODEX = ROOT / 'development/tools/cli-rehearsal/usr/local/bin/codex'
RULES = '''prefix_rule(pattern=["sample"],decision="allow")
prefix_rule(pattern=["sample", "confirm"], decision="prompt")
prefix_rule(pattern=["sample", "confirm", "deny"], decision="forbidden")
prefix_rule(pattern=["sample", "confirm", "deny", "again"], decision="allow")
prefix_rule(pattern=["sample", "多 字节"], decision="forbidden")
'''


class Policy(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir=HERE, prefix='execpolicy-')
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.temp = self.root / 'tmp'
        self.temp.mkdir()
        mock = patch.object(tempfile, 'tempdir', str(self.temp))
        mock.start()
        self.addCleanup(mock.stop)
        self.addCleanup(self.assert_clean)

    def assert_clean(self):
        self.assertEqual(list(self.temp.iterdir()), [])

    def check(self, argv, rules=RULES):
        return bridge.dispatch(dict(op='execpolicy', rules=rules, argv=argv))

    def test_limits_before_cli(self):
        with patch.object(bridge.subprocess, 'run') as invoke:
            for rules in (None, '', '  ', 'a\x00b', '中'*10923, 'a'*32769):
                with self.subTest(rules=type(rules)), self.assertRaises(ValueError):
                    self.check(['sample'], rules)
            for argv in (None, 'sample', [], [' '], ['sample', None], ['sample', 'x\x00'],
                         ['sample']*257, ['a'*32768], ['中'*10923]):
                with self.subTest(argv=type(argv)), self.assertRaises(ValueError):
                    self.check(argv)
            with self.assertRaises(ValueError):
                bridge.dispatch(dict(op='execpolicy', argv=['sample'], rules=RULES, file='ignored.rules'))
            invoke.assert_not_called()

    def test_literal_argv_clean_environment_and_output(self):
        tokens = ['--config', 'literal=true', 'one two', '', '中文']
        def invoke(args, **kw):
            home = Path(kw['env']['CODEX_HOME'])
            self.assertEqual(home.parent, self.temp)
            policy = home/'reviewed.rules'
            self.assertEqual(policy.read_bytes(), RULES.encode())
            self.assertEqual(args, ['/usr/local/bin/codex', 'execpolicy', 'check', '--rules',
                                    str(policy), '--', *tokens])
            self.assertEqual(kw['stdin'], subprocess.DEVNULL)
            self.assertEqual(kw['stderr'], subprocess.DEVNULL)
            self.assertTrue(kw['check'])
            self.assertLessEqual(kw['timeout'], 8)
            self.assertFalse(kw.get('shell'))
            self.assertEqual(kw['cwd'], home/'scratch')
            self.assertEqual(kw['env']['HOME'], str(home))
            self.assertNotIn('OUTER_TEST_MARKER', kw['env'])
            kw['stdout'].write(b'{"matchedRules":[{"detail":"local only"}],"decision":"prompt"}')
        with patch.dict(os.environ, OUTER_TEST_MARKER='fixture'), patch.object(bridge.subprocess, 'run', invoke):
            self.assertEqual(self.check(tokens), dict(decision='prompt', matched=True))

    def test_bad_replies_and_timeout_rejected(self):
        def invoke(args, **kw):
            kw['stdout'].write(data)
        with patch.object(bridge.subprocess, 'run', invoke):
            for data in (b'', b'null', b'bad', b'{"decision":"allow"}',
                         b'{"matchedRules":[],"decision":"allow"}', b'{"matchedRules":[{}]}',
                         b'{"matchedRules":[{}],"decision":"unknown"}',
                         b'{"matchedRules":[{}],"decision":"allow"}' + b' '*262144):
                with self.subTest(output=data[:50]), self.assertRaises(ValueError):
                    self.check(['sample'])
        with patch.object(bridge.subprocess, 'run', side_effect=subprocess.TimeoutExpired('cmd', 8)):
            with self.assertRaises(subprocess.TimeoutExpired):
                self.check(['sample'])

    @unittest.skipUnless(CODEX.is_file(), 'requires the pinned project CLI')
    def test_cli_decisions_and_conflicts(self):
        with patch.object(bridge, 'CODEX', str(CODEX)):
            for argv, decision in ((['sample'], 'allow'),
                                   (['sample', 'confirm'], 'prompt'),
                                   (['sample', 'confirm', 'deny'], 'forbidden'),
                                   (['sample', 'confirm', 'deny', 'again'], 'forbidden'),
                                   (['sample', '多 字节'], 'forbidden'),
                                   (['sample', '多', '字节'], 'allow'),
                                   (['unknown'], None), (['--version'], None)):
                with self.subTest(argv=argv):
                    self.assertEqual(self.check(argv), dict(decision=decision or 'prompt', matched=bool(decision)))
                    self.assert_clean()

    @unittest.skipUnless(CODEX.is_file(), 'requires the pinned project CLI')
    def test_bridge_rejects_invalid_policy_and_never_runs_tokens(self):
        marker = self.root/'would-have-run'
        rules = 'prefix_rule(pattern=["touch"], decision="allow")'
        messages = [dict(op='execpolicy', argv=['touch', str(marker)], rules=text)
                    for text in ['invalid-synthetic-rule(', rules]]
        encoded = ''.join(json.dumps(r)+'\n' for r in messages).encode()
        output = io.StringIO()
        with patch.object(bridge, 'CODEX', str(CODEX)), patch.object(bridge.sys, 'argv', ['bridge.py']), \
             patch.object(bridge.sys, 'stdin', io.TextIOWrapper(io.BytesIO(encoded))), redirect_stdout(output):
            bridge.main()
        first, second = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(set(first), {'error'})
        self.assertEqual(second, dict(decision='allow', matched=True))
        self.assertFalse(marker.exists())
        self.assertNotIn(str(marker), output.getvalue())
        self.assertNotIn('synthetic-rule', output.getvalue())


if __name__ == '__main__':
    unittest.main()
