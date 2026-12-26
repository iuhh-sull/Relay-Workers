"""Offline tests. Only a new anonymous PTY and the local fixture directory are used."""
import hashlib
import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import queue
import tempfile
import threading
import types
import unittest
from unittest.mock import patch
import tty

HERE = Path(__file__).parent
SOURCES = HERE.parents[1] / 'release' / 'runtime' / 'sandbox'


def load(name):
    spec = importlib.util.spec_from_file_location(name, SOURCES / (name + '.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


client = load('client')
bridge = load('bridge')


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def test_cli_config(self):
        for effort in ('ultra', 'persistent', 'custom'):
            args = client.arguments(dict(model='model', effort=effort, access='read',
                                         confirmedPrompt='task'), 3000, '1'*32)
            self.assertEqual(args[-2:], ['--', 'task'])
            config = dict(args[i+1].split('=', 1) for i, key in enumerate(args) if key == '-c')
            self.assertEqual(config['model_reasoning_effort'], json.dumps(effort))
            for kind in ('stream', 'request'):
                self.assertEqual(config['model_providers.relay.'+kind+'_max_retries'], '0')
            self.assertNotIn('mcp_servers.box.tools.run.approval_mode', config)
            self.assertEqual(json.loads(config['mcp_servers.box.args'])[-1], '1'*32)

    def test_continuous_stream_idle(self):
        for value in (True, False, None, 'true'):
            q = dict(model='mock')
            if value is not None:
                q['continuous_retry'] = value
            args = client.arguments(q, 3000, 'offline')
            flags = dict(args[i+1].split('=', 1) for i, key in enumerate(args) if key == '-c')
            self.assertEqual(flags.get('model_providers.relay.stream_idle_timeout_ms'),
                             '900000' if value is True else None)
            for kind in ('stream', 'request'):
                self.assertEqual(flags['model_providers.relay.'+kind+'_max_retries'], '0')

    def test_frozen_cli_settings(self):
        opts = dict(model_context_window=100000, model_verbosity='high',
                    model_reasoning_summary='concise', hide_agent_reasoning=True,
                    tool_output_token_limit=4096)
        args = client.arguments(dict(model='mock', cli=opts), 3000, 'offline')
        flags = dict(args[i+1].split('=', 1) for i, key in enumerate(args) if key == '-c')
        for k, v in opts.items():
            self.assertEqual(json.loads(flags[k]), v)
        for k, v in [('approval_policy', 'never'), ('model_verbosity', 'bad'),
                     ('model_context_window', 0), ('tool_output_token_limit', True)]:
            with self.assertRaises(ValueError):
                client.arguments(dict(model='mock', cli={k:v}), 3000, 'offline')

    def test_pty_partial_write_and_request_barrier(self):
        fd, peer = os.openpty()
        self.addCleanup(os.close, fd)
        self.addCleanup(os.close, peer)
        tty.setraw(peer)
        t = object.__new__(client.Terminal)
        t.fd, t.offset, t.closed, t.reply = fd, 0, False, None
        t.pending, t.dimensions = bytearray(), None
        t.pid = 0
        t.server = types.SimpleNamespace(requests=queue.Queue(), disconnected=threading.Event())
        t.report = self.root / 'events'
        t.report.write_text('{"tool":"run"}')
        replies = queue.Queue(maxsize=32)
        t.server.requests.put(({'relay': True}, replies))
        os.write(peer, '界'.encode())
        write = os.write
        with patch.object(client.os, 'waitpid', return_value=(0, 0)):
            q = {'rows': 40, 'cols': 100}
            with patch.object(client.os, 'write', lambda fd, data: write(fd, data[:2])):
                res = t.poll(dict(q, keys=base64.b64encode(b'hello')))
            self.assertEqual(base64.b64decode(res['terminal']), '界'.encode())
            self.assertIsNone(res['request'])
            self.assertEqual(res['keyCapacity'], 65533)
            with t.report.open('a') as f:
                f.write('\n')
            res = t.poll(q)
            self.assertEqual(res['events'], [{'tool': 'run'}])
            self.assertEqual(res['request'], {'relay': True})
            self.assertEqual(os.read(peer, 5), b'hello')
            frame = {'end': True, 'data': ''}
            t.poll(dict(q, frames=[frame]))
            self.assertIsNone(t.reply)
            self.assertEqual(replies.get_nowait(), frame)

    def test_mcp_write_receipt_and_scope(self):
        events = []
        rpc = dict(id=1, method='tools/call', params=dict(name='write_file',
                   arguments=dict(path='fixture.txt', text='42')))
        for scope in ('read', 'write'):
            stdin = types.SimpleNamespace(buffer=io.BytesIO(json.dumps(rpc).encode()))
            with patch.object(bridge, 'root', self.root), patch.object(bridge.sys, 'stdin', stdin), \
                    patch.object(bridge.sys, 'stdout', io.StringIO()) as stdout, \
                    patch.object(bridge, 'record', lambda event_id, event: events.append(event)):
                bridge.mcp(scope, '1'*32)
            result = json.loads(stdout.getvalue())['result']
            if scope == 'read':
                self.assertTrue(result['isError'])
                self.assertEqual(events, [])
                self.assertFalse((self.root / 'fixture.txt').exists())
        self.assertEqual((self.root / 'fixture.txt').read_text(), '42')
        self.assertEqual([e['state'] for e in events], ['started', 'finished'])
        self.assertEqual(events[0]['execution_id'], events[1]['execution_id'])
        self.assertEqual(events[0]['arguments_sha256'], events[1]['arguments_sha256'])
        self.assertEqual(events[1]['result_sha256'], hashlib.sha256(result['content'][0]['text'].encode()).hexdigest())

    def test_switch_requires_ready_candidate(self):
        old = types.SimpleNamespace(close=lambda: closed.append('old'))
        new = types.SimpleNamespace(ready=False, closed=False, server=types.SimpleNamespace(
            disconnected=threading.Event()))
        closed = []
        with patch.object(bridge, 'terminal', old), patch.object(bridge, 'candidate', new):
            with self.assertRaises(ValueError):
                bridge.dispatch({'op':'switch'})
            self.assertEqual(closed, [])
            new.ready = True
            self.assertEqual(bridge.dispatch({'op':'switch'}), {'switched':True})
            self.assertEqual(closed, ['old'])
            self.assertIs(bridge.terminal, new)
            self.assertIsNone(bridge.candidate)


if __name__ == '__main__':
    unittest.main()
