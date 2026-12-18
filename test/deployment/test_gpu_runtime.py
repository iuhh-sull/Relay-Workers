"""Offline, synthetic CUDA stubs exercise the real command policy and admission."""
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
SANDBOX = HERE.parents[1] / 'release/runtime/sandbox'
DRIVER = '''
int cuInit(unsigned flags) {return flags;}
int cuDeviceGetCount(int *count) {*count=1;return 0;}
int cuDeviceGet(int *d, int n) {*d=n;return n;}
int cuDeviceGetName(char *out, int len, int d) {
    const char name[] = "NVIDIA GeForce RTX 5080";
    __builtin_memcpy(out, name, sizeof(name));return d;
}
int cuDeviceTotalMem_v2(unsigned long *size, int d) {*size=16384UL<<20;return d;}
int cuDevicePrimaryCtxRetain(void **ctx, int d) {*ctx=(void*)1;return d;}
int cuCtxSetCurrent(void *ctx) {return ctx != (void*)1;}
int cuMemGetInfo_v2(unsigned long *free, unsigned long *total) {
    *free=4096UL<<20;*total=16384UL<<20;return 0;
}
'''


def load(script):
    spec = importlib.util.spec_from_file_location('gpu_fixture', script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class GPU(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.image = self.root/'test image'
        self.work = self.root/'copy'
        self.work.mkdir()
        self.wsl = self.root/'wsl'
        self.lib = self.wsl/'lib'
        self.lib.mkdir(parents=True)
        self.script = self.root/'gpu-runtime.sh'
        # Relocate fixed sources in this fixture only. Production has no
        # parameter or environment variable for a host GPU path.
        self.script.write_text((SANDBOX/'gpu-runtime.sh').read_text().replace(
            'local wsl=/usr/lib/wsl dxg=/dev/dxg', 'local wsl='+str(self.wsl)+' dxg=/dev/full'))
        for sub in ['lib', 'drivers']:
            (self.image/'usr/lib/wsl'/sub).mkdir(parents=True)
        self.env = patch.dict(os.environ, {}, clear=False)
        self.env.start()
        self.addCleanup(self.env.stop)
        os.environ.pop('RELAY_GPU_ACTIVE', None)

    def flags(self,mode='auto',memory='0'):
        result = subprocess.run(['/bin/bash','-euc',
            'source "$1"; relay_gpu_runtime "$2" "$3" "$4"; printf "%s\\0" "${gpu_runtime_flags[@]}"',
            'gpu',str(self.script),str(self.image),mode,memory],check=True,timeout=5,capture_output=True)
        return [s.decode() for s in result.stdout.split(b'\0') if s]

    def test_whitelist_and_default(self):
        self.assertEqual(self.flags('off'),[])
        self.assertEqual(self.flags(),['--setenv','RELAY_GPU_REASON','driver'])
        real = self.lib/'libcuda.so.1.1'
        real.touch()
        (self.lib/'libcuda.so.1').symlink_to(real.name)
        driver = self.wsl/'drivers/nv_dispi.inf_amd64_1345a3cefe9d0421'
        driver.mkdir(parents=True)
        (driver/'libnvoptix.so.1').touch()
        (driver/'other.dll').touch()
        (self.lib/'private.txt').touch()
        (self.lib/'libnvextra.so.1').symlink_to(self.script)
        extra = self.wsl/'drivers/other.inf_amd64_1345a3cefe9d0421'
        extra.mkdir()
        (extra/'libnvignored.so.1').touch()
        args=self.flags(memory='2048')
        self.assertIn('--dev-bind',args)
        self.assertEqual(args[-6:],['--setenv','RELAY_GPU_REASON','candidate','--setenv','RELAY_GPU_MIN_MIB','2048'])
        self.assertIn(str(self.lib/'libcuda.so.1'),args)
        self.assertIn(str(driver/'libnvoptix.so.1'),args)
        self.assertEqual(args.count('--remount-ro'),2)
        self.assertFalse(any(name in arg for name in ('private','other','libnvextra') for arg in args))
        self.assertNotIn('--bind',args)
        for value in ('-1','03','1048577','UNKNOWN'):
            with self.assertRaises(subprocess.CalledProcessError):
                self.flags(memory=value)
        (self.image/'usr/lib/wsl/drivers').rmdir()
        self.assertEqual(self.flags(),['--setenv','RELAY_GPU_REASON','image'])

    def test_missing_driver_denies_access_without_disabling_cpu(self):
        bridge=load(SANDBOX/'bridge.py')
        bridge.root=self.work
        bridge.GPU_REASON='driver'
        self.assertEqual(bridge.gpu_info(True),dict(gpu_access=False,gpu_reason='driver',gpu_count=0))
        reply=bridge.run('test -z "$LD_LIBRARY_PATH" && echo cpu',5)
        self.assertEqual(reply['stdout'],'cpu\n')
        self.assertTrue(reply['isolated'])

    @unittest.skipUnless(shutil.which('gcc'),'requires gcc for a synthetic driver')
    def test_isolated_real_probe_with_fake_cuda_abi(self):
        library=self.work/'libcuda.so.1'
        subprocess.run(['gcc','-shared','-fPIC','-x','c','-','-o',str(library)],
                       input=DRIVER.encode(),check=True,timeout=8)
        for filename in ['bridge.py','command.py']:
            text=(SANDBOX/filename).read_text().replace('/dev/dxg','/dev/full').replace('/usr/lib/wsl/lib',str(self.work))
            (self.root/filename).write_text(text)
        bridge=load(self.root/'bridge.py')
        bridge.root=self.work
        bridge.GPU_REASON='candidate'
        bridge.GPU_MINIMUM='2048'
        self.assertEqual(bridge.gpu_info(True),dict(gpu_access=True,gpu_reason='ready',gpu_count=1,
                         gpu_name='NVIDIA GeForce RTX 5080',gpu_memory_mib=16384,gpu_free_mib=4096))
        reply=bridge.run('test -n "$LD_LIBRARY_PATH" && head -c 1 /dev/full | wc -c',5)
        self.assertEqual(reply['stdout'],'1\n')
        bridge.GPU_MINIMUM='8192'
        self.assertEqual(bridge.gpu_info(True)['gpu_reason'],'vram')
        self.assertNotIn('RELAY_GPU_ACTIVE',os.environ)
        reply=bridge.run('test -z "$LD_LIBRARY_PATH" && ! head -c 1 /dev/full 2>/dev/null && echo fallback',5)
        self.assertEqual(reply['stdout'],'fallback\n')
        library.unlink()
        self.assertEqual(bridge.gpu_info(True)['gpu_reason'],'probe')
        self.assertEqual(bridge.gpu_info(False)['gpu_access'],False)


if __name__=='__main__':
    unittest.main()
