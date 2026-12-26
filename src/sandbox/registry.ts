import type {SandboxDriver} from './driver.js';
import {LinuxBwrapDriver} from './linux-bwrap-driver.js';
import {DarwinUnsupportedDriver,UnsupportedSandboxDriver} from './unsupported-driver.js';
import {WslSandboxDriver} from './wsl-driver.js';

let overrideDriver:SandboxDriver|undefined;
let defaultDriver:SandboxDriver|undefined;

export function resolveSandboxDriver(platform:NodeJS.Platform=process.platform):SandboxDriver{
 if(platform==='win32')return new WslSandboxDriver({platform});
 if(platform==='linux')return new LinuxBwrapDriver({platform});
 if(platform==='darwin')return new DarwinUnsupportedDriver();
 return new UnsupportedSandboxDriver();
}

export function activeSandboxDriver():SandboxDriver{
 if(overrideDriver)return overrideDriver;
 return defaultDriver??=resolveSandboxDriver();
}

export function setSandboxDriverForTest(driver?:SandboxDriver){
 overrideDriver=driver;
}

export function isSandboxPlatformSupported(platform:NodeJS.Platform=process.platform,env:NodeJS.ProcessEnv=process.env){
 return resolveSandboxDriver(platform).supported(env);
}
