"""Linux command contract with a fresh synthetic copy. No external requests."""
from pathlib import Path
import importlib.util
import os
import shlex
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


class Command(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir=HERE, prefix='command-')
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.work = self.root / 'copy'
        self.work.mkdir()
        self.local = self.root / 'control'
        self.local.mkdir()
        self.temp = self.root / 'scratch'
        self.temp.mkdir()
        self.begin(patch.object(bridge, 'root', self.work))
        self.begin(patch.object(tempfile, 'tempdir', str(self.temp)))
        self.begin(patch.dict(os.environ, {'SYNTHETIC_CONTROL_SETTING': 'outer-marker'}))

    def begin(self, mock):
        mock.start()
        self.addCleanup(mock.stop)

    def invoke(self, command, seconds=8):
        output = bridge.run(command, seconds)
        self.assertTrue(output['isolated'], output)
        self.assertFalse(output['timeout'], output)
        self.assertEqual(output['code'], 0, output)
        self.assertEqual(list(self.temp.iterdir()), [])
        return output['stdout']

    def test_private_temp_and_loopback_denied(self):
        control = self.local / 'synthetic-receipt'
        control.write_text('unmodified')
        program = """import os, socket, tempfile
from pathlib import Path
assert 'SYNTHETIC_CONTROL_SETTING' not in os.environ
assert 'CODEX_HOME' not in os.environ
assert os.environ['HOME'] == tempfile.gettempdir()
p=Path(%r)
for action in (p.read_bytes, lambda:p.write_text('modified'), lambda: list(p.parent.iterdir()), socket.socket):
    try:
        action()
    except PermissionError:
        pass
    else:
        raise RuntimeError('restricted operation unexpectedly permitted')
with tempfile.TemporaryDirectory() as d:
    (Path(d)/'local.txt').write_text('private scratch')
Path('result.md').write_text('work')
print('ok')
""" % str(control)
        self.assertEqual(self.invoke('python3 -c '+shlex.quote(program)).strip(), 'ok')
        self.assertEqual(control.read_text(), 'unmodified')
        self.assertEqual((self.work / 'result.md').read_text(), 'work')

    def test_statistics_and_compiler(self):
        (self.work/'data.txt').write_text('6 8 4')
        self.assertEqual(self.invoke("python3 -c \"import statistics;print(statistics.mean(map(int,open('data.txt').read().split())))\"").strip(),'6')
        (self.work/'example.c').write_text('#include <stdio.h>\nint main(void){puts("compiled");return 0;}')
        self.assertEqual(self.invoke('gcc example.c -o program && ./program').strip(),'compiled')

    def test_private_loopback_http(self):
        import socket
        if [name for _, name in socket.if_nameindex()] != ['lo']:
            self.skipTest('requires an isolated network containing only lo')
        with patch.object(bridge, 'PRIVATE_LOOPBACK', True):
            program = """import socket, http.server, http.client, threading
class Echo(http.server.BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_GET(self):
        assert self.path == '/api/health'
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'HTTP_TEST_OK')
with http.server.HTTPServer(('127.0.0.1',0), Echo) as web:
    thread=threading.Thread(target=web.handle_request)
    thread.start()
    conn=http.client.HTTPConnection('127.0.0.1',web.server_port,timeout=3)
    conn.request('GET','/api/health')
    response=conn.getresponse()
    assert response.status==200
    print(response.read().decode())
    thread.join(3)
for operation in (lambda:socket.socket(socket.AF_UNIX),
                  lambda:socket.socket(socket.AF_INET,socket.SOCK_DGRAM),
                  lambda:socket.socket().bind(('127.0.0.1',1024)),
                  lambda:socket.create_connection(('127.0.0.1',1024),1)):
    try: operation()
    except PermissionError: pass
    else: raise RuntimeError('restricted socket operation unexpectedly permitted')
"""
            self.assertEqual(self.invoke('python3 -c '+shlex.quote(program)).strip(), 'HTTP_TEST_OK')

    def test_command_timeout_and_bounded_output(self):
        reply=bridge.run('sleep 15',1)
        self.assertTrue(reply['timeout'])
        self.assertTrue(reply['isolated'])
        reply=bridge.run('python3 -c "print(50000*chr(65))"',8)
        self.assertTrue(reply['truncated'])
        self.assertEqual(reply['stdout'],'A'*24576)

    def test_no_command_without_policy(self):
        wrong=self.local/'bridge.py'
        wrong.write_text('')
        with patch.object(bridge, '__file__', str(wrong)):
            reply=bridge.run('touch must-not-run',5)
        self.assertFalse(reply['isolated'])
        self.assertEqual(reply['code'],126)
        self.assertFalse((self.work / 'must-not-run').exists())

    def test_file_api_is_atomic_and_rejects_links(self):
        bridge.write_copy('./input.md', b'old')
        with patch.object(bridge.os,'replace',side_effect=OSError('simulated disk error')):
            with self.assertRaises(OSError):
                bridge.write_copy('input.md',b'new')
        self.assertEqual(bridge.read_copy('input.md', 100),b'old')
        self.assertEqual([p.name for p in self.work.iterdir()],['input.md'])
        bridge.write_copy('sub/empty',b'')
        self.assertEqual(bridge.read_copy('sub/empty',0),b'')
        control=self.local / 'authorized-fixture.txt'
        control.write_text('untouched')
        (self.work / 'symlink').symlink_to(control)
        (self.work / 'shortcut').symlink_to(self.local)
        (self.work / 'alias').hardlink_to(control)
        for name in ('symlink','shortcut/authorized-fixture.txt','alias','../control/authorized-fixture.txt'):
            with self.assertRaises((ValueError,OSError)):
                bridge.read_copy(name,1024)
            with self.assertRaises((ValueError,OSError)):
                bridge.write_copy(name,b'not permitted')
        self.assertEqual(control.read_text(),'untouched')


if __name__ == '__main__':
    unittest.main()
