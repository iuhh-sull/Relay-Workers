[CmdletBinding()]
param(
 [ValidateSet('Install','Update','RestoreRuntime','Remove','Check','SetupSandbox','ListKeys','SetKey','RestoreKey','RemoveKey','Resume','Configure')]
 [string]$Action='Check',
 [string]$Name,
 [ValidateSet('base','extended','data','media','graphics','dev','docs')][string[]]$Groups=@('extended')
)
$ErrorActionPreference='Stop'
$store=Join-Path $env:LOCALAPPDATA 'CodexWorkersV2'
$homePath=if($env:CODEX_HOME){$env:CODEX_HOME}else{Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex'}
$cfg=Join-Path $homePath 'config.toml'
$catalog=Join-Path $store 'relay-local-v2'
$plugin=Join-Path $PSScriptRoot 'plugins\relay-workers'
$slot='relay-workers@relay-local-v2'
function Find-RelayCodex {
 foreach($candidate in @('codex.exe','codex.cmd')){
   $command=Get-Command $candidate -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
   if($command){return $command.Source}
 }
 throw '未找到 Codex CLI。请安装支持 plugin 子命令的版本并重新打开终端。'
}
function Test-RelayOwned {
 $marker=Join-Path $catalog '.relay-owned'
 if(!(Test-Path -LiteralPath $marker -PathType Leaf) -or
    ((Get-Item -LiteralPath $catalog -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    ((Get-Item -LiteralPath $marker -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)){
   throw '已有同名市场或归属不明。保留原目录与注册信息。'
 }
}
function Backup-RelayConfig {
 if(Test-Path -LiteralPath $cfg){
   $bak=Join-Path $homePath ('config.relay-'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff')+'.toml.bak')
   Copy-Item -LiteralPath $cfg -Destination $bak -ErrorAction Stop
   Write-Host ('备份 '+[IO.Path]::GetFileName($bak))
 }
}
function Invoke-RelayPlugin([string[]]$Options){
 $out=& $codex plugin @Options 2>&1
 if($LASTEXITCODE -ne 0){throw ('Codex CLI 操作失败 '+($Options[0..1] -join ' '))}
}
function Read-RelayStatus {
 $json=(& $codex plugin list --marketplace relay-local-v2 --json 2>$null | Out-String)
 if($LASTEXITCODE -ne 0){throw '未能读取 Codex 插件状态。请确认 CLI 支持 plugin list --marketplace relay-local-v2 --json。'}
 $list=$json | ConvertFrom-Json
 if($list.installed -isnot [array]){throw '无法识别 Codex 插件列表格式，保留已有安装。'}
 ($list.installed | Where-Object {$_.pluginId -eq $slot}) | Select-Object -First 1
}
function Test-RelayMcp {
 $json=(& $codex mcp get relay-workers-v2 --json 2>$null | Out-String)
 if($LASTEXITCODE -ne 0){return $false}
 $entry=$json | ConvertFrom-Json
 return $entry.name -eq 'relay-workers-v2' -and $entry.enabled -is [bool] -and $entry.enabled
}
function Update-RelayRuntime {
 # Do not uninstall a running stdio server. Windows can keep the directory in use.
 $source=Join-Path $catalog 'plugins\relay-workers'
 $dest=Join-Path $homePath 'plugins\cache\relay-local-v2\relay-workers\2.0.0'
 Test-RelayOwned
 $files=@(Get-ChildItem -LiteralPath $plugin -Recurse -Force -File | ForEach-Object {[IO.Path]::GetRelativePath($plugin,$_.FullName)})
 $edits=@()
 foreach($root in @($source,$dest)){
   Test-RelayManifest $root
   $installed=@(Get-ChildItem -LiteralPath $root -Recurse -File -Force | ForEach-Object {[IO.Path]::GetRelativePath($root,$_.FullName)})
   if(Compare-Object -ReferenceObject $files -DifferenceObject $installed){throw '文件清单变化，请关闭使用该插件的进程后重新安装'}
   foreach($name in $files){
     $old=Join-Path $root $name
     $new=Join-Path $plugin $name
     if((Get-FileHash -LiteralPath $old).Hash -eq (Get-FileHash -LiteralPath $new).Hash){continue}
     if($name.Replace('\','/') -in @('.mcp.json','.codex-plugin/plugin.json')){throw '注册清单变化，请关闭使用该插件的进程后重新安装'}
     $tag=if($root -eq $dest){'cache'}else{'source'}
     $edits+=[pscustomobject]@{file=$old;input=$new;relative="$tag\$name"}
   }
 }
 if(!$edits.Count){Write-Host '运行包已经一致';return}
 $backup=Join-Path $store ('runtime-backup-'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
 $null=New-Item -ItemType Directory -Path $backup
 Copy-Item -LiteralPath $source -Destination (Join-Path $backup 'source') -Recurse -Force
 Copy-Item -LiteralPath $dest -Destination (Join-Path $backup 'cache') -Recurse -Force
 foreach($tag in @('source','cache')){Test-RelayManifest (Join-Path $backup $tag)}
 try{
   foreach($edit in $edits){
     $temp=$edit.file+'.'+[guid]::NewGuid().ToString()+'.tmp'
     try{
       Copy-Item -LiteralPath $edit.input -Destination $temp
       [IO.File]::Move($temp,$edit.file,$true)
     }finally{if([IO.File]::Exists($temp)){[IO.File]::Delete($temp)}}
     if((Get-FileHash -LiteralPath $edit.file).Hash -ne (Get-FileHash -LiteralPath $edit.input).Hash){throw '更新校验失败'}
   }
   foreach($root in @($source,$dest)){Test-RelayManifest $root}
 }catch{
   foreach($edit in $edits){Copy-Item -LiteralPath (Join-Path $backup $edit.relative) -Destination $edit.file -Force}
   throw
 }
 Write-Host '已备份并校验更新项' $edits.Count '备份名' ([IO.Path]::GetFileName($backup))
}
function Test-RelayManifest([string]$Root) {
 $target=Get-Item -LiteralPath $Root -Force
 if(($target.Attributes -band [IO.FileAttributes]::ReparsePoint) -or @(Get-ChildItem -LiteralPath $Root -Recurse -Force -Attributes ReparsePoint).Count){throw '运行目录含链接，停止操作'}
 $sum=Join-Path $Root 'SHA256SUMS'
 $files=@(Get-ChildItem -LiteralPath $Root -File -Force -Recurse)
 $seen=@{}
 foreach($line in [IO.File]::ReadAllLines($sum)){
   if($line -notmatch '^([0-9a-f]{64})  ([A-Za-z0-9_./-]+)$'){throw '无效的校验清单'}
   $relative=$Matches[2]
   $hash=$Matches[1]
   if($relative.StartsWith('/') -or $relative.Split('/') -contains '..' -or $seen.ContainsKey($relative)){throw '校验清单路径异常'}
   $item=Join-Path $Root $relative
   if((Get-FileHash -Algorithm SHA256 -LiteralPath $item).Hash -ne $hash){throw "文件校验失败 $relative"}
   $seen[$relative]=$true
 }
 if($seen.Count+1 -ne $files.Count){throw '运行包文件数量不匹配'}
 foreach($file in $files){
   $relative=[IO.Path]::GetRelativePath($Root,$file.FullName).Replace('\','/')
   if($relative -ne 'SHA256SUMS' -and !$seen.ContainsKey($relative)){throw "未登记文件 $relative"}
 }
}
function Test-RelayRuntime{
 Test-RelayManifest $plugin
 $nodeVersion=& node.exe -p 'process.versions.node'
 if($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^(\d+)\.' -or [int]$Matches[1] -lt 24){throw '需要 Node.js 24 或更高版本'}
 $package=Get-ChildItem -LiteralPath $plugin -File -Recurse -Force
 foreach($p in $package){
  if($p.Name -match '(^\.env|\.dpapi|[.]log$|^auth[.]json$|^config[.]toml$)' -or ($p.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw '运行包内存在异常文件'}
  if([IO.File]::ReadAllText($p.FullName) -match 'sk-[A-Za-z0-9_-]{24,}|[A-Z]:\\Users\\[^\\]+\\|-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[a-zA-Z0-9+/=]{20,}'){throw ('运行包需要复核 '+$p.Name)}
 }
 foreach($f in @('.codex-plugin\plugin.json','.mcp.json','profiles.json')){
  $null=Get-Content -LiteralPath (Join-Path $plugin $f) -Encoding utf8 -Raw | ConvertFrom-Json
 }
 foreach($entry in @('server.mjs','demo.mjs')){
   & node.exe --check (Join-Path $plugin $entry)
   if($LASTEXITCODE -ne 0){throw "Node 语法检查未通过 $entry"}
 }
}
if($Action -eq 'RestoreRuntime'){
 if($Name -notmatch '^runtime-backup-\d{8}-\d{6}-\d{3}$'){throw '请用 -Name 指定 Update 输出的完整备份名。'}
 $backupRoot=Join-Path $store $Name
 if((Get-Item -LiteralPath $backupRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw '备份目录含链接，停止操作。'}
 $plugin=Join-Path $backupRoot 'cache'
}
Test-RelayRuntime
switch($Action){
 'ListKeys' {& "$plugin\vault.ps1" -Action list;return}
 'SetKey' {& "$plugin\vault.ps1" -Action set -Name $Name;return}
 'RestoreKey' {& "$plugin\vault.ps1" -Action restore -Name $Name;return}
 'RemoveKey' {& "$plugin\vault.ps1" -Action remove -Name $Name;return}
 'Resume' {
   if($Name -notmatch '^[a-f0-9-]{36}$'){throw '需要完整任务 ID'}
   & node.exe "$plugin\server.mjs" attend $Name
   if($LASTEXITCODE -ne 0){throw '未能恢复指定任务，请核对任务编号与状态。'}
   return
 }
 'Configure' {
   $null=New-Item -ItemType Directory -Path $store -Force
   $d=Join-Path $store 'profiles.json'
   if(!(Test-Path -LiteralPath $d)){Copy-Item -LiteralPath "$plugin\profiles.json" -Destination $d}
   Write-Host $d; return
 }
 'SetupSandbox' {
  $linux=(& wsl.exe --exec wslpath -u $plugin | Out-String).Trim()
  if($LASTEXITCODE -ne 0 -or !$linux.StartsWith('/')){throw '无法定位 WSL 文件'}
  & wsl.exe --exec /bin/bash "$linux/sandbox/setup.sh" @Groups
  if($LASTEXITCODE -ne 0){throw '构建隔离镜像失败'}
  return
 }
}
$codex=Find-RelayCodex
$null=New-Item -ItemType Directory -Path $store -Force
Push-Location -LiteralPath $store
try{
 $cur=Read-RelayStatus
 if($Action -eq 'Remove'){
   Test-RelayOwned
   if($cur){Backup-RelayConfig;Invoke-RelayPlugin @('remove',$slot)}
   Backup-RelayConfig;Invoke-RelayPlugin @('marketplace','remove','relay-local-v2')
   Write-Host '已注销插件和市场。任务、凭据与隔离镜像保留。';return
 }
 if($Action -eq 'RestoreRuntime' -and !$cur.installed){throw '未找到已安装的 2.0 插件。请先核对安装目录。'}
 if($Action -in @('Update','RestoreRuntime') -and $cur.installed){
  Update-RelayRuntime
 }elseif($Action -in @('Install','Update') -and !$cur){
  $null=New-Item -ItemType Directory -Path (Join-Path $store 'inbox') -Force
  $null=New-Item -ItemType Directory -Path (Join-Path $store 'jobs') -Force
  if(Test-Path -LiteralPath $catalog){
    Test-RelayOwned
    $backup=$catalog+'-backup-'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff')
    if(![IO.Path]::GetFullPath($backup).StartsWith($store+[IO.Path]::DirectorySeparatorChar)){throw '备份目标不正确'}
    Rename-Item -LiteralPath $catalog -NewName ([IO.Path]::GetFileName($backup))
  }
  $null=New-Item -ItemType Directory -Path $catalog
  $null=New-Item -ItemType File -Path "$catalog\.relay-owned"
  Copy-Item -LiteralPath "$PSScriptRoot\.agents","$PSScriptRoot\plugins" -Destination $catalog -Recurse -Force
  Test-RelayManifest (Join-Path $catalog 'plugins\relay-workers')
  Backup-RelayConfig
  Invoke-RelayPlugin @('marketplace','add',$catalog,'--json')
  Backup-RelayConfig
  Invoke-RelayPlugin @('add',$slot,'--json')
  $cur=Read-RelayStatus
 }
 $dest=Join-Path $homePath 'plugins\cache\relay-local-v2\relay-workers\2.0.0\server.mjs'
 $hashOK=(Test-Path -LiteralPath $dest) -and ((Get-FileHash -LiteralPath $dest).Hash -eq (Get-FileHash -LiteralPath "$plugin\server.mjs").Hash)
 if($hashOK){
  $root=Split-Path -LiteralPath $dest
  Test-RelayManifest $root
  $hashOK=(Get-FileHash -LiteralPath "$root\SHA256SUMS").Hash -eq (Get-FileHash -LiteralPath "$plugin\SHA256SUMS").Hash
 }
 $mcp=Test-RelayMcp
 [pscustomobject]@{Plugin=$slot;Installed=[bool]$cur.installed;Enabled=[bool]$cur.enabled;RuntimeMatch=$hashOK;McpEnabled=[bool]$mcp}
 if(-not($cur.installed -and $cur.enabled -and $hashOK -and $mcp)){throw '尚未通过正式插件检查。已安装版本与当前包不同请用 Update，插件或 MCP 未启用请核对 Codex 配置。'}
}finally{Pop-Location}
