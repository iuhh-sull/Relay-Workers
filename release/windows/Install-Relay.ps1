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

Write-Host 'Relay Workers 2.7.0 · 首次安装'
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
$priorVersions=@('2.6.0','2.5.0','2.4.2','2.4.1','2.4.0','2.3.1')
if($registeredVersion -in $priorVersions -or ($priorVersions | Where-Object { Test-Path -LiteralPath (Join-Path $cache $_) })){
 # PowerShell reformats exception text to fit the console width. Keep
 # copyable commands on separate lines even when stderr is redirected.
 [Console]::Error.WriteLine(@'
旧插件仍在使用时，请先保存任务，正常退出后台和相关 Codex 窗口，再双击「一键升级.cmd」。
若已注销旧插件并保留市场目录，请核对 MIGRATION.md「注销后重新安装」的条件，再依次运行
.\manage.ps1 -Action Install
.\manage.ps1 -Action Check
'@)
 throw '检测到 Relay Workers 旧版文件，未覆盖。'
}
if((Test-Path -LiteralPath $market) -and $registeredVersion -cne '2.7.0'){
 throw '本地市场已有其他版本或无法确认来源，已保留原目录。请先按 MIGRATION.md 核对旧安装。'
}
# Reject an unowned market before preparing the WSL image, even without a plugin cache.
if(Test-Path -LiteralPath $market){& $manage -Action CheckMarket}
$missing=@()
$nodeReady=(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue) -and
    (& node.exe -p 'process.versions.node') -match '^(\d+)\.' -and [int]$Matches[1] -ge 24
if($nodeReady){Write-Host '工作台 · Node.js 已就绪'}else{$missing+='工作台需要 Node.js 24 或更高版本。'}
if(Get-Command codex.exe,codex.cmd -CommandType Application -ErrorAction SilentlyContinue){
 Write-Host '主端接入 · 找到 Codex CLI'
}else{$missing+='主端接入需要支持 plugin 子命令的 Codex CLI。'}
if(Get-Command wsl.exe -CommandType Application -ErrorAction SilentlyContinue){
 Write-Host '隔离执行 · 找到 WSL，将核对 Ubuntu 和工具镜像'
}else{$missing+='隔离执行需要 Ubuntu amd64 的 WSL2 发行版。'}
if($missing.Count){
 if($nodeReady){Write-Host '只看工作台可先双击「启动本目录新版.cmd」。'}
 throw (($missing -join [Environment]::NewLine)+[Environment]::NewLine+'补齐后重新打开终端。若曾临时指定 WSL 发行版，请在新终端重新指定后再运行一键安装。')
}
$reuse=(Test-Path -LiteralPath $cache) -and @(Get-ChildItem -LiteralPath $cache -Force).Count -gt 0
if($reuse){
 try{& $manage -Action Check | Out-Null}
 catch{throw "已保留现有插件。请按 MIGRATION.md 核对市场、缓存和 MCP。$($_.Exception.Message)"}
 Write-Host '已核验并复用 2.7.0 插件。'
}

Write-Host '[2/3] 检查 Ubuntu WSL2 基础镜像'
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
$linux=(@() | & wsl.exe @options --exec wslpath -u $plugin | Out-String).Trim()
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
    found = [name for name in ('codex', 'python3', 'pip3', 'node', 'npm', 'gcc', 'git')
             if any((image / folder / name).is_file() for folder in ('usr/local/bin','usr/bin','bin'))]
    print('Image tools: ' + ', '.join(found), file=sys.stderr)
    print('ready')
'@
$state=(@() | & wsl.exe @options --exec /usr/bin/python3 -I -B -c $probe "$linux/sandbox/images.py" | Out-String).Trim()
if($LASTEXITCODE -ne 0 -or $state -cnotin @('missing','ready')){
 throw '无法核实隔离环境，未重建镜像。请检查 Ubuntu 普通用户、Python 3.11+、systemd 和 bwrap，已有镜像可在「设置 → 工具镜像与依赖」核对。'
}
if($state -ceq 'missing'){
 Write-Host '首次下载并验证基础镜像，可能需要几分钟。'
 try{& $manage -Action SetupSandbox -Groups base}
 catch{
  $retry=if(([string]$env:RELAY_WSL_DISTRO).Trim()){
   '本次临时指定了 WSL 发行版。修复后请在原终端的解压目录运行 .\一键安装.cmd。'
  }else{'修复后再双击「一键安装.cmd」。'}
  throw "$($_.Exception.Message) 请按上方失败步骤核对所选 WSL 的直连或代理设置和可用磁盘空间。$([Environment]::NewLine)$retry"
 }
}else{Write-Host '已复用通过隔离自检的默认镜像，跳过下载。'}

Write-Host '[3/3] 核对本地插件并打开工作台'
if(!$reuse){
 try{& $manage -Action Install | Out-Null}
 catch{throw "$($_.Exception.Message) 请在解压目录用 PowerShell 7 运行 .\manage.ps1 -Action Check 核对插件注册。"}
 Write-Host '插件已安装。请重新打开 Codex 以加载 MCP。'
}
Write-Host '首次使用请在「设置 → 站点与限额」选择或登记站点。使用 Ollama、LiteLLM 或 Magpie 时，请选择本机网关。'
& $open
