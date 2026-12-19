#Requires -Version 7.0
[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
$manage=Join-Path $PSScriptRoot 'manage.ps1'
$open=Join-Path $PSScriptRoot 'Open-Workbench.ps1'
$plugin=Join-Path $PSScriptRoot 'plugins/relay-workers'
$store=Join-Path $env:LOCALAPPDATA 'CodexWorkersV2'
$codexHome=if($env:CODEX_HOME){$env:CODEX_HOME}else{Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex'}
$cache=Join-Path $codexHome 'plugins/cache/relay-local-v2/relay-workers'
$market=Join-Path $store 'relay-local-v2'

Write-Host 'Relay Workers 2.4.1 · 首次安装'
Write-Host '仅在缺少基础镜像时从 Ubuntu 官方源和 npm 下载工具及 Linux Codex CLI，存放在 WSL 用户目录 ~/.local/share/relay-workers-v2。'
Write-Host '在当前用户的 Codex 中注册本地插件和 MCP，然后打开工作台。不会安装系统依赖或填写站点凭据。'
foreach($file in @($manage,$open,(Join-Path $plugin 'sandbox/images.py'),(Join-Path $plugin 'SHA256SUMS'))){
 if(!(Test-Path -LiteralPath $file -PathType Leaf)){throw '安装文件不完整。请完整解压 ZIP 到新目录，再双击「一键安装.cmd」。'}
}

Write-Host '[1/3] 检查本机插件和运行环境'
$manifest=Join-Path $market 'plugins/relay-workers/.codex-plugin/plugin.json'
$registeredVersion=if(Test-Path -LiteralPath $manifest -PathType Leaf){
 (Get-Content -LiteralPath $manifest -Raw -Encoding utf8 | ConvertFrom-Json).version
}
if($registeredVersion -in @('2.4.0','2.3.1') -or (Test-Path -LiteralPath (Join-Path $cache '2.3.1')) -or (Test-Path -LiteralPath (Join-Path $cache '2.4.0'))){
 throw '检测到 Relay Workers 旧版，未覆盖。请先保存任务，正常退出后台和相关 Codex 窗口，再双击「一键升级.cmd」。'
}
if((Test-Path -LiteralPath $market) -and $registeredVersion -cne '2.4.1'){
 throw '本地市场已有其他版本或无法确认来源，已保留原目录。请先按 MIGRATION.md 核对旧安装。'
}
if(!(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue) -or
    (& node.exe -p 'process.versions.node') -notmatch '^(\d+)\.' -or [int]$Matches[1] -lt 24){
 throw '请先安装 Node.js 24 或更高版本，重新打开终端后重试。'
}
if(!(Get-Command codex.exe,codex.cmd -CommandType Application -ErrorAction SilentlyContinue)){
 throw '请先安装支持 plugin 子命令的 Codex CLI，重新打开终端后重试。'
}
$reuse=(Test-Path -LiteralPath $cache) -and @(Get-ChildItem -LiteralPath $cache -Force).Count -gt 0
if($reuse){
 try{& $manage -Action Check | Out-Null}
 catch{throw "已保留现有插件。请按 MIGRATION.md 核对市场、缓存和 MCP。$($_.Exception.Message)"}
 Write-Host '已核验并复用 2.4.1 插件。'
}

Write-Host '[2/3] 检查 Ubuntu WSL2 基础镜像'
if(!(Get-Command wsl.exe -CommandType Application -ErrorAction SilentlyContinue)){
 throw '请先准备 Ubuntu amd64 的 WSL2 发行版。仅查看界面可双击「打开子代理工作台.cmd」。'
}
# Use the same distribution as SetupSandbox and the workbench.
$distro=([string]$env:RELAY_WSL_DISTRO).Trim()
$location=Join-Path $store 'storage.json'
if(!$distro -and (Test-Path -LiteralPath $location -PathType Leaf)){
 $saved=Get-Content -LiteralPath $location -Raw -Encoding utf8 | ConvertFrom-Json
 if($saved.schema -ne 1 -or $saved.distro -isnot [string]){throw '请在工作台「设置 → 保存位置与 WSL」核对发行版。'}
 $distro=$saved.distro.Trim()
}
$options=@()
if($distro){
 if($distro -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._ -]{0,126}$'){throw '请核对 RELAY_WSL_DISTRO 或工作台中的发行版名称。'}
 $options=@('-d',$distro)
}
$linux=(& wsl.exe @options --exec wslpath -u $plugin | Out-String).Trim()
if($LASTEXITCODE -ne 0 -or !$linux.StartsWith('/') -or $linux -match '[\r\n]'){
 throw '无法定位 WSL 文件。请用 wsl.exe -l -v 核对 Ubuntu 发行版，再到工作台「设置 → 保存位置与 WSL」选择它。'
}
# An unreadable link or failed isolation probe is not an absent image.
$probe=@'
import pathlib, runpy, sys
base=pathlib.Path.home()/'.local/share/relay-workers-v2'
try:
    (base/'current').lstat()
except FileNotFoundError:
    print('missing')
else:
    registry=runpy.run_path(sys.argv[1])
    image=registry['resolve'](base, 'default')
    registry['installer']['check_image'](image, registry['cli_version'](image))
    print('ready')
'@
$state=(& wsl.exe @options --exec /usr/bin/python3 -I -B -c $probe "$linux/sandbox/images.py" | Out-String).Trim()
if($LASTEXITCODE -ne 0 -or $state -cnotin @('missing','ready')){
 throw '无法核实隔离环境，未重建镜像。请检查 Ubuntu 普通用户、Python 3.11+、systemd 和 bwrap，已有镜像可在「设置 → 工具镜像与依赖」核对。'
}
if($state -ceq 'missing'){
 Write-Host '首次下载并验证基础镜像，可能需要几分钟。'
 try{& $manage -Action SetupSandbox -Groups base}
 catch{throw "$($_.Exception.Message) 请检查 WSL 中的网络、磁盘空间和 ~/.local/share/relay-workers-v2/setup.log，再双击「一键安装.cmd」。"}
}else{Write-Host '已复用通过隔离自检的默认镜像，跳过下载。'}

Write-Host '[3/3] 核对本地插件并打开工作台'
if(!$reuse){
 try{& $manage -Action Install | Out-Null}
 catch{throw "$($_.Exception.Message) 请在解压目录用 PowerShell 7 运行 .\manage.ps1 -Action Check 核对插件注册。"}
 Write-Host '插件已安装。请重新打开 Codex 以加载 MCP。'
}
Write-Host '首次使用请在「设置 → 站点与限额」选择或登记站点。'
& $open
