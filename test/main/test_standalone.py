"""Drive only the synthetic local PTY and the pinned CLI in the integration test."""
import os, pty, time, select, signal, unittest, fcntl, termios, struct

class Standalone(unittest.TestCase):
    def test_standalone(self):
        pid, fd = pty.fork()
        if not pid:
            os.execlp("node","node","test/main/standalone-live.mjs")
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH",36,110,0,0))
        try:
            sent = 0
            buf = b''
            end = time.monotonic()+40
            while time.monotonic()<end:
                if not select.select([fd],[],[],1)[0]:
                    continue
                try:
                    chunk=os.read(fd,65536)
                except OSError:
                    break
                if not chunk:
                    break
                buf=(buf+chunk)[-65536:]
                if sent==0 and b'Enter' in buf:
                    time.sleep(.12)
                    os.write(fd,b'\r')
                    sent=1
                for n, msg in enumerate((b'TRY_WRITE',b'WRITE_APPROVED'),1):
                    if sent==n and b'__QUEUED_%d__'%n in buf:
                        time.sleep(.35)
                        os.write(fd,b'\x1b[200~'+msg+b'\x1b[201~\r')
                        sent+=1
            self.assertIn(b'__PASS__',buf,repr(buf[-1000:]))
            self.assertEqual(os.waitpid(pid,0)[1],0)
            pid=0
        finally:
            os.close(fd)
            if pid and not os.waitpid(pid,os.WNOHANG)[0]:
                os.kill(pid,signal.SIGTERM)
                os.waitpid(pid,0)
if __name__=='__main__':
    unittest.main()
