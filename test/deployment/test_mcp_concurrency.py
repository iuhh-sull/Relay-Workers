"""Bounded MCP scheduling. No real commands, sockets or user files."""
import contextlib
import importlib.util
import json
from pathlib import Path
import queue
import threading
import types
import unittest
from unittest.mock import patch
import uuid

path = Path(__file__).resolve().parents[2] / 'release/runtime/sandbox/bridge.py'
spec = importlib.util.spec_from_file_location('mcp_bridge', path)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class Transport:
    def __init__(self):
        self.lines = queue.Queue()
        self.replies = queue.Queue()

    def send(self, **req):
        self.lines.put((json.dumps(req) + '\n').encode())

    def call(self, ident, name='read_file', **args):
        self.send(id=ident, method='tools/call', params={'name':name, 'arguments':args or {'path':str(ident)}})

    def cancel(self, ident):
        self.send(method='notifications/cancelled', params={'requestId':ident})

    def receive(self):
        return self.replies.get(timeout=3)

    def write(self, raw):
        self.replies.put(json.loads(raw))

    def flush(self):
        pass


class Scheduler(unittest.TestCase):
    @contextlib.contextmanager
    def session(self, dynamic, *, read=None, write=None, run=None):
        transport = Transport()
        stdin = types.SimpleNamespace(buffer=iter(transport.lines.get, None))
        with patch.object(bridge.sys, 'stdin', stdin), patch.object(bridge.sys, 'stdout', transport), \
             patch.object(bridge, 'authorize', return_value=True), patch.object(bridge, 'record'), \
             patch.object(bridge, 'read_page', side_effect=read), patch.object(bridge, 'write_copy', side_effect=write), \
             patch.object(bridge, 'run', side_effect=run):
            worker = threading.Thread(target=bridge.mcp, args=('exec', uuid.uuid4().hex),
                                      kwargs={'tool_socket':'mock-gate', 'dynamic_steps':dynamic})
            worker.start()
            try:
                yield transport
            finally:
                transport.lines.put(None)
                worker.join(5)
                self.assertFalse(worker.is_alive())

    def test_dynamic_parallel_reads_and_exclusive_barriers(self):
        entered = queue.Queue()
        reads = threading.Event()
        writes = threading.Event()
        commands = threading.Event()
        def read(args):
            entered.put(args['path'])
            reads.wait(3)
            return args['path'], {'truncated':False}
        def write(*args):
            entered.put('write')
            writes.wait(3)
        def run(*args, **kwargs):
            entered.put('run')
            commands.wait(3)
            return dict(stdout='', code=0, timeout=False, truncated=False)
        with self.session(True, read=read, write=write, run=run) as t:
            t.send(id=0, method='tools/list')
            catalog = t.receive()['result']['tools']
            self.assertEqual({x['name'] for x in catalog if x.get('annotations',{}).get('readOnlyHint')},
                             {'list_files','read_file','view_image','relay_step'})
            t.call(1)
            t.call(2)
            t.call(3, 'write_file', path='a', text='x')
            t.call(4, 'run', command='echo hello')
            t.call(5)
            t.send(id='ready', method='ping')
            self.assertEqual(t.receive()['id'], 'ready')
            self.assertEqual({entered.get(timeout=3), entered.get(timeout=3)}, {'1','2'})
            self.assertTrue(entered.empty())
            reads.set()
            self.assertEqual({t.receive()['id'], t.receive()['id']}, {1,2})
            self.assertEqual(entered.get(timeout=3), 'write')
            self.assertTrue(entered.empty())
            writes.set()
            self.assertEqual(t.receive()['id'], 3)
            self.assertEqual(entered.get(timeout=3), 'run')
            self.assertTrue(entered.empty())
            commands.set()
            self.assertEqual(t.receive()['id'], 4)
            self.assertEqual(entered.get(timeout=3), '5')
            self.assertEqual(t.receive()['id'], 5)

    def test_static_reads_are_serial_and_accept_cancel(self):
        entered = queue.Queue()
        release = threading.Event()
        def read(args):
            entered.put(args['path'])
            release.wait(3)
            return args['path'], {'truncated':False}
        with self.session(False, read=read) as t:
            t.send(id=0, method='tools/list')
            self.assertFalse(any(x.get('annotations',{}).get('readOnlyHint') for x in t.receive()['result']['tools']))
            t.call(1)
            self.assertEqual(entered.get(timeout=3), '1')
            t.call(2)
            t.call(3)
            t.cancel(2)
            reply = t.receive()
            self.assertEqual(reply['id'], 2)
            self.assertIn('Nothing ran', reply['result']['content'][0]['text'])
            self.assertTrue(entered.empty())
            release.set()
            self.assertEqual([t.receive()['id'], t.receive()['id']], [1,3])
            self.assertEqual(entered.get(timeout=3), '3')

    def test_disconnect_discards_queued_writes(self):
        entered = threading.Event()
        stopping = threading.Event()
        release = threading.Event()
        calls = []
        class Pool(bridge.ThreadPoolExecutor):
            def shutdown(self, *args, **kwargs):
                stopping.set()
                return super().shutdown(*args, **kwargs)
        def write(path, data):
            calls.append(path)
            entered.set()
            release.wait(3)
        with patch.object(bridge, 'ThreadPoolExecutor', Pool), self.session(True, write=write) as t:
            t.call(1, 'write_file', path='first', text='x')
            self.assertTrue(entered.wait(3))
            t.call(2, 'write_file', path='queued', text='x')
            t.lines.put(None)
            self.assertTrue(stopping.wait(3))
            release.set()
        self.assertEqual(calls, ['first'])

    def test_full_queue_still_accepts_cancel_and_ping(self):
        entered = threading.Event()
        release = threading.Event()
        def write(*args):
            entered.set()
            release.wait(3)
        def read(args):
            return args['path'], {'truncated':False}
        with self.session(True, read=read, write=write) as t:
            t.call(0, 'write_file', path='a', text='x')
            self.assertTrue(entered.wait(3))
            for ident in range(1,513):
                t.call(ident)
            t.cancel(1)
            t.call(513)
            t.send(id='ping', method='ping')
            self.assertEqual(t.receive()['error']['message'], 'tool_queue_full')
            self.assertEqual(t.receive()['id'], 1)
            self.assertEqual(t.receive()['id'], 'ping')
            release.set()
            self.assertEqual(t.receive()['id'], 0)
            self.assertEqual({t.receive()['id'] for _ in range(511)}, set(range(2,512)) | {513})


if __name__ == '__main__':
    unittest.main()
