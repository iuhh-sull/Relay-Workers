import json
import contextlib
import importlib.util
import io
import queue
import threading
import time
import types
import uuid
from unittest.mock import patch
import pathlib
import runpy
import socket
import tempfile
import unittest


CLIENT = runpy.run_path('release/runtime/sandbox/client.py')
PermitGate = CLIENT['PermitGate']
CommandGate = CLIENT['CommandGate']


class PermitConcurrencyTest(unittest.TestCase):
    def test_reviewed_command_cannot_be_displaced(self):
        with tempfile.TemporaryDirectory() as folder:
            gate = CommandGate(folder)
            clients = []
            events = [{'tool': 'command_policy', 'state': 'requested',
                       'execution_id': key * 32, 'argv': [key]}
                      for key in ('a', 'b')]
            try:
                for event in events:
                    peer = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
                    peer.settimeout(1)
                    peer.connect(gate.path)
                    peer.sendall(gate.digest(event))
                    clients.append(peer)
                self.assertTrue(gate.observe(events[0]))
                self.assertFalse(gate.observe(events[1]))
                self.assertEqual(clients[1].recv(1), b'B')
                self.assertEqual(gate.pending['execution_id'], events[0]['execution_id'])
                gate.review({'op': 'check', 'rules': [], 'argv': ['a']},
                            lambda rules, argv: {'decision': 'allow'})
                allow = gate.validate({'execution_id': events[0]['execution_id'], 'allow': True})
                gate.answer(allow)
                self.assertEqual(clients[0].recv(1), b'1')
            finally:
                gate.close()
                for peer in clients:
                    peer.close()

    def test_slow_connection_does_not_block_ready_peer(self):
        with tempfile.TemporaryDirectory() as folder:
            gate = PermitGate(folder)
            slow = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            ready = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            event = {'tool': 'tool_permit', 'state': 'requested', 'method': 'read_file',
                     'execution_id': 'a' * 32, 'arguments_sha256': 'c' * 64}
            try:
                slow.connect(gate.path)
                ready.connect(gate.path)
                ready.settimeout(1)
                ready.sendall(gate.digest(event))
                self.assertTrue(gate.observe(event))
                gate.answer(gate.prepare([{'execution_id': event['execution_id'], 'allow': True}]))
                self.assertEqual(ready.recv(1), b'1')
                self.assertEqual(len(gate.waiting), 1)
            finally:
                gate.close()
                slow.close()
                ready.close()

    def test_cancelled_peer_does_not_discard_batch(self):
        with tempfile.TemporaryDirectory() as folder:
            gate = PermitGate(folder)
            clients = []
            events = [{'tool': 'tool_permit', 'state': 'requested', 'method': 'read_file',
                       'execution_id': key * 32, 'arguments_sha256': 'c' * 64}
                      for key in ('a', 'b')]
            try:
                for event in events:
                    peer = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
                    peer.settimeout(1)
                    peer.connect(gate.path)
                    peer.sendall(gate.digest(event))
                    clients.append(peer)
                for event in events:
                    self.assertTrue(gate.observe(event))
                prepared = gate.prepare([{'execution_id': event['execution_id'], 'allow': True}
                                         for event in events])
                clients[0].close()
                gate.answer(prepared)
                self.assertEqual(clients[1].recv(1), b'1')
                self.assertFalse(gate.pending)
            finally:
                gate.close()
                for peer in clients:
                    peer.close()

    def test_out_of_order_requests_and_batched_replies_match_by_digest(self):
        with tempfile.TemporaryDirectory() as folder:
            gate = PermitGate(folder)
            clients = {}
            events = [
                {'tool': 'tool_permit', 'state': 'requested', 'method': 'relay_step',
                 'execution_id': 'a' * 32, 'request': '{"ticket":"t","seq":1}'},
                {'tool': 'tool_permit', 'state': 'requested', 'method': 'read_file',
                 'execution_id': 'b' * 32, 'arguments_sha256': 'c' * 64},
                {'tool': 'tool_permit', 'state': 'requested', 'method': 'relay_step',
                 'execution_id': 'd' * 32, 'request': '{"ticket":"t","seq":2}'},
            ]
            try:
                for event in events:
                    peer = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
                    peer.settimeout(1)
                    peer.connect(gate.path)
                    peer.sendall(gate.digest(event))
                    clients[event['execution_id']] = peer

                for event in (events[2], events[0], events[1]):
                    self.assertTrue(gate.observe(event))
                with self.assertRaises(ValueError):
                    gate.observe(events[0])

                decisions = [
                    {'execution_id': 'd' * 32, 'allow': False, 'step_reply': '{"error":"revoked"}'},
                    {'execution_id': 'b' * 32, 'allow': False},
                    {'execution_id': 'a' * 32, 'allow': True,
                     'step_reply': '{"name":"read_file","args":{"path":"a.txt"}}'},
                ]
                prepared = gate.prepare(decisions)
                gate.answer(prepared)
                received = {key: peer.recv(120001) for key, peer in clients.items()}
                self.assertEqual(received['a' * 32], b'S{"name":"read_file","args":{"path":"a.txt"}}')
                self.assertEqual(received['b' * 32], b'0')
                self.assertEqual(received['d' * 32], b'S{"error":"revoked"}')
                self.assertFalse(gate.pending)
            finally:
                gate.close()
                for peer in clients.values():
                    peer.close()

    def test_malformed_and_unmatched_batches_fail_closed(self):
        with tempfile.TemporaryDirectory() as folder:
            gate = PermitGate(folder)
            try:
                with self.assertRaises(ValueError):
                    gate.prepare([{'execution_id': 'f' * 32, 'allow': True}])
                with self.assertRaises(ValueError):
                    gate.prepare([{'execution_id': 'f' * 32, 'allow': True}] * 65)
            finally:
                gate.close()


class BridgeCancellationTest(unittest.TestCase):
    def test_cancel_waiting_for_permit_records_unexecuted_receipt(self):
        self.exercise_cancel(False)

    def test_cancel_waiting_for_command_review_never_executes(self):
        self.exercise_cancel(True)

    def exercise_cancel(self, structured):
        spec = importlib.util.spec_from_file_location('bridge_cancel_test', 'release/runtime/sandbox/bridge.py')
        bridge = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(bridge)
        lines = queue.Queue()
        requested = threading.Event()
        reply = threading.Event()
        records = []
        class Input:
            def __iter__(self):
                while (line := lines.get()) is not None:
                    yield line
        def send(value):
            lines.put((json.dumps(value) + '\n').encode())
        def authorize(*args, **kwargs):
            requested.set()
            self.assertTrue(reply.wait(3))
            return True
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            output = io.StringIO()
            with patch.object(bridge, 'root', root), patch.object(bridge.sys, 'stdin', types.SimpleNamespace(buffer=Input())), \
                 patch.object(bridge, 'record', lambda _id, row: records.append(dict(row))), \
                 patch.object(bridge, 'authorize', side_effect=authorize), contextlib.redirect_stdout(output):
                thread = threading.Thread(target=bridge.mcp, args=('exec', uuid.uuid4().hex),
                                          kwargs=({'channel':str(root / 'review')} if structured else {'tool_socket':str(root / 'gate')}))
                thread.start()
                try:
                    call = ({'name':'run', 'arguments':{'argv':['touch', 'must-not-exist']}} if structured
                            else {'name':'write_file', 'arguments':{'path':'must-not-exist', 'text':'x'}})
                    send({'id':7, 'method':'tools/call', 'params':call})
                    self.assertTrue(requested.wait(3))
                    send({'method':'notifications/cancelled', 'params':{'requestId':7}})
                    send({'id':8, 'method':'ping'})
                    deadline = time.monotonic() + 3
                    while '"id":8' not in output.getvalue() and time.monotonic() < deadline:
                        time.sleep(0.01)
                    self.assertIn('"id":8', output.getvalue())
                finally:
                    reply.set()
                    lines.put(None)
                    thread.join(3)
                self.assertFalse(thread.is_alive())
            self.assertFalse((root / 'must-not-exist').exists())
            self.assertEqual([row['state'] for row in records], ['started', 'failed'])
            self.assertTrue(records[-1]['interrupted'])
            self.assertFalse(records[-1]['uncertain'])
            self.assertEqual(records[0]['execution_id'], records[1]['execution_id'])
            result = next(row for row in map(json.loads, output.getvalue().splitlines()) if row['id'] == 7)
            self.assertTrue(result['result']['isError'])
            self.assertIn('Nothing ran', result['result']['content'][0]['text'])


if __name__ == '__main__':
    unittest.main()
