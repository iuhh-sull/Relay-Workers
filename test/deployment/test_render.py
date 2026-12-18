"""No hardware, Blender binary, real project or host installation used."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch
import zlib

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('renderer', HERE.parents[1] / 'release/runtime/sandbox/render.py')
renderer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(renderer)
SCENE = b'BLENDER-v503' + b'\0'*100
BINDS = ['--dev-bind', '/dev/dxg', '/dev/dxg']
REQUEST = dict(op='start', mode='hybrid', backend='auto', image='studio', image_revision='image.test',
               frame=7, samples=16, width=32, height=32, vram_mib=2048, memory_gib=32, cpu_percent=0,
               size=len(SCENE), sha256=hashlib.sha256(SCENE).hexdigest())


def chunk(kind, body):
    return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind+body))


def frame(extra=b''):
    return renderer.PNG + chunk(b'IHDR', struct.pack('>IIBBBBB', 32, 32, 8, 2, 0, 0, 0)) + extra + \
        chunk(b'IDAT', zlib.compress(b'\0'*(32*(1+32*3)))) + chunk(b'IEND', b'')


class Render(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_closed_request_and_frame(self):
        renderer.validate(REQUEST)
        for edits in [{'script':'unknown'}, {'scene':'other.blend'}, {'mode':'off'}, {'width':True},
                      {'backend':'opencl'}, {'height':4096,'width':4096}, {'image':'../../other'}]:
            with self.assertRaises(renderer.Refused):
                renderer.validate({**REQUEST,**edits})
        self.assertEqual(renderer.png(frame(chunk(b'tEXt', b'not needed')),32,32),frame())
        for invalid in (frame() + b'tail', frame()[:-1], frame()[:-5]+b'abcde', frame(chunk(b'FAKE', b''))):
            with self.assertRaises(renderer.Refused):
                renderer.png(invalid,32,32)
        with self.assertRaises(renderer.Refused):
            renderer.png(frame(),33,32)
        with self.assertRaisesRegex(renderer.Refused,'scene'):
            renderer.stage(REQUEST,self.root,io.BytesIO(b'BLENDER-v503' + b'1'*100),lambda _:None)

    def test_renderer_only_binds_device_for_gpu_modes(self):
        def args(q):
            return renderer.command(q,self.root,self.root/'input',self.root/'out',
                                    '/usr/bin/blender','test-unit',None,BINDS)
        a=args(REQUEST)
        self.assertIn('--disable-autoexec',a)
        self.assertIn('--factory-startup',a)
        self.assertIn('--unshare-all',a)
        self.assertIn('MemoryMax=32768M',a)
        self.assertIn('SYCL_CONFIG_FILE_NAME',a)
        self.assertIn('/dev/null',a)
        self.assertFalse(any('CPUQuota' in arg for arg in a))
        self.assertIn('/dev/dxg',a)
        self.assertNotIn('scene.blend',a)
        self.assertEqual(json.loads(a[-1])['samples'],16)
        cpu=args(dict(REQUEST,mode='cpu',cpu_percent=370))
        self.assertIn('CPUQuota=370%',cpu)
        self.assertNotIn('/dev/dxg',cpu)
        self.assertNotIn('LD_LIBRARY_PATH',cpu)
        self.assertFalse(any('wsl/lib' in arg for arg in cpu))

    def test_gpu_choice_soft_budget_and_missing_telemetry(self):
        one=b'GPU-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa, NVIDIA A100, 40960, 3000, 37960, 1\n'
        two=b'GPU-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb, NVIDIA GeForce RTX 5080, 16384, 1024, 15360, 54\n'
        with patch.object(renderer.subprocess,'run') as smi:
            smi.return_value.stdout=one+two
            selected,info=renderer.telemetry()
            self.assertTrue(selected.startswith('GPU-b'))
            self.assertEqual(info['utilization'],54)
            self.assertEqual(info['vram_used_mib'],1024)
            smi.return_value.stdout=two.replace(b'54\n',b'[N/A]\n')
            self.assertNotIn('utilization',renderer.telemetry(selected)[1])
            smi.side_effect=OSError()
            self.assertEqual(renderer.telemetry(),(None,{}))
        self.assertTrue(renderer.memory_low(REQUEST,{'vram_free_mib':120}))
        self.assertTrue(renderer.memory_low(dict(REQUEST,vram_mib=64),{}))
        self.assertFalse(renderer.memory_low(REQUEST,info))

    def test_single_gpu_retry_then_cpu_and_cleanup(self):
        image=self.root/'images/image.test'
        exe=image/'usr/bin/blender'
        exe.parent.mkdir(parents=True)
        exe.touch(mode=0o700)
        lib=self.root/'lib'
        lib.mkdir()
        (lib/'libcuda.so.1').touch()
        calls=[]
        def supervise(q,args,unit,out,gpu,initial,fallback,pipe):
            calls.append(q['mode'])
            if len(calls)==1:
                raise renderer.Refused('vram')
            self.assertNotIn('/dev/dxg',args)
            self.assertNotIn('CUDA_VISIBLE_DEVICES',args)
            self.assertEqual(fallback,'vram')
            (out/'frame.png').write_bytes(frame())
            return {'engine':'CPU','device':'CPU','mode':'cpu','fallback':fallback}
        with patch.object(renderer.os,'geteuid',return_value=1000), \
             patch.object(renderer.runpy,'run_path',return_value={'resolve':lambda base,name,revision:image}), \
             patch.object(renderer,'driver_flags',return_value=BINDS), \
             patch.object(renderer,'emit'), patch.object(renderer,'telemetry',return_value=(None,{})), \
             patch.object(renderer,'supervise',side_effect=supervise):
            result,output=renderer.run(REQUEST,io.BytesIO(SCENE),self.root)
        self.assertEqual(calls,['hybrid','cpu'])
        self.assertEqual(result['fallback'],'vram')
        self.assertEqual(output,frame())
        self.assertEqual(list(self.root.glob('render.*')),[])


if __name__=='__main__':
    unittest.main()
