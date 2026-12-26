#Requires -Version 7.0
[CmdletBinding()]
param(
 [ValidateSet('Install','Upgrade','Rollback','Update','RestoreRuntime','Remove','Check','CheckMarket','SetupSandbox','ListKeys','SetKey','RestoreKey','RemoveKey','Resume','Configure')]
 [string]$Action='Check',
 [string]$Name,
 [switch]$ConfirmDataBackup,
 [switch]$SyncAntigravity,
 [ValidateSet('base','extended','data','media','graphics','dev','docs')][string[]]$Groups=@('extended')
)
$ErrorActionPreference='Stop'
$store=Join-Path $env:LOCALAPPDATA 'CodexWorkersV2'
$homePath=if($env:CODEX_HOME){$env:CODEX_HOME}else{Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex'}
$cfg=Join-Path $homePath 'config.toml'
$catalog=Join-Path $store 'relay-local-v2'
$plugin=Join-Path $PSScriptRoot 'plugins\relay-workers'
$cache=Join-Path $homePath 'plugins\cache\relay-local-v2\relay-workers\2.6.0'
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
if($Action -eq 'CheckMarket'){
 Test-RelayOwned
 return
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
function Test-RelayPath([string]$Actual,[string]$Expected) {
 if(!$Actual){return $false}
 $normActual=$Actual -replace '^\\\\\?\\',''
 $normExpected=$Expected -replace '^\\\\\?\\',''
 if(![IO.Path]::IsPathFullyQualified($normActual)){return $false}
 $left=[IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($normActual))
 $right=[IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($normExpected))
 if($IsWindows){return [String]::Equals($left,$right,[StringComparison]::OrdinalIgnoreCase)}
 return [String]::Equals($left,$right,[StringComparison]::Ordinal)
}
function Read-RelayStatus([string[]]$Versions=@('2.6.0')) {
 $json=(& $codex plugin list --marketplace relay-local-v2 --json 2>$null | Out-String)
 if($LASTEXITCODE -ne 0){throw '未能读取 Codex 插件状态。请确认 CLI 支持 plugin list --marketplace relay-local-v2 --json。'}
 $list=$json | ConvertFrom-Json
 if($list.installed -isnot [array]){throw '无法识别 Codex 插件列表格式，保留已有安装。'}
 $matchesFound=@($list.installed | Where-Object {$_.pluginId -eq $slot})
 if(!$matchesFound.Count){return}
 $row=$matchesFound[0]
 if($matchesFound.Count -ne 1 -or $row.version -cnotin $Versions -or
    $row.source.source -ne 'local' -or $row.marketplaceSource.sourceType -ne 'local' -or
    !(Test-RelayPath $row.marketplaceSource.source $catalog) -or
    !(Test-RelayPath $row.source.path (Join-Path $catalog 'plugins\relay-workers'))){
   throw '同名插件的版本或市场来源与本机 2.0 安装不符，保留已有安装与注册。'
 }
 $row
}
function Get-RelayMcp {
 $json=(& $codex mcp get relay-workers-v2 --json 2>$null | Out-String)
 if($LASTEXITCODE -ne 0){return}
 $json | ConvertFrom-Json
}
function Test-RelayMcp([string]$ExpectedCache=$cache) {
 $entry=Get-RelayMcp
 if(!$entry){return $false}
 $launch=$entry.transport
 if(!$launch){return $false}
 return $entry.name -ceq 'relay-workers-v2' -and $entry.enabled -is [bool] -and $entry.enabled -and
    $launch.type -ceq 'stdio' -and $launch.command -ceq 'node' -and
    $launch.args -is [array] -and $launch.args.Count -eq 1 -and $launch.args[0] -ceq 'server.mjs' -and
    (Test-RelayPath $launch.cwd $ExpectedCache)
}
function Get-RelayRegistration([string]$File,[string]$Name){
 # Compare the registration itself. Display text and the MCP timeout can
 # change between releases without moving the installation or entry point.
 $data=Get-Content -LiteralPath $File -Encoding utf8 -Raw | ConvertFrom-Json -AsHashtable
 if($Name -eq '.mcp.json'){
   $entry=$data.mcpServers['relay-workers-v2']
   if(!$entry -or $entry.command -cne 'node' -or $entry.args.Count -ne 1 -or
      $entry.args[0] -cne 'server.mjs' -or $entry.cwd -cne '.' -or
      $entry.tool_timeout_sec -notin @(105,150)){throw 'MCP 注册变化，请核对后重新安装'}
   $null=$entry.Remove('tool_timeout_sec')
 }else{
   $null=$data.Remove('description')
   if($data.interface){
     foreach($field in @('displayName','shortDescription','longDescription','defaultPrompt')){
       $null=$data.interface.Remove($field)
     }
   }
 }
 $data | ConvertTo-Json -Depth 30 -Compress
}
function Update-RelayRuntime {
 # Do not uninstall a running stdio server. Windows can keep the directory in use.
 $source=Join-Path $catalog 'plugins\relay-workers'
 $dest=$cache
 Test-RelayOwned
 $files=@(Get-ChildItem -LiteralPath $plugin -Recurse -Force -File | ForEach-Object {[IO.Path]::GetRelativePath($plugin,$_.FullName)})
 $edits=@()
 foreach($root in @($source,$dest)){
   Test-RelayManifest $root
   $installed=@(Get-ChildItem -LiteralPath $root -Recurse -File -Force | ForEach-Object {[IO.Path]::GetRelativePath($root,$_.FullName)})
   $tag=if($root -eq $dest){'cache'}else{'source'}
   $changes=@(Compare-Object -ReferenceObject $files -DifferenceObject $installed -CaseSensitive)
   foreach($change in $changes){
     if($change.InputObject -cne 'demo.mjs' -or ($change.SideIndicator -eq '<=' -and $Action -ne 'RestoreRuntime')){
       throw '文件清单变化，请关闭使用该插件的进程后重新安装'
     }
     if($change.SideIndicator -eq '=>'){
       $edits+=[pscustomobject]@{file=(Join-Path $root 'demo.mjs');input='';remove=$true;added=$false;relative="$tag\demo.mjs"}
     }
   }
   foreach($name in $files){
     $old=Join-Path $root $name
     $new=Join-Path $plugin $name
     $added=$installed -cnotcontains $name
     if(!$added -and (Get-FileHash -LiteralPath $old).Hash -eq (Get-FileHash -LiteralPath $new).Hash){continue}
     $relative=$name.Replace('\','/')
     if($relative -in @('.mcp.json','.codex-plugin/plugin.json') -and
        (Get-RelayRegistration $old $relative) -cne (Get-RelayRegistration $new $relative)){
       throw '注册清单变化，请关闭使用该插件的进程后重新安装'
     }
     $edits+=[pscustomobject]@{file=$old;input=$new;remove=$false;relative="$tag\$name";added=$added}
   }
 }
 if(!$edits.Count){Write-Host '运行包已经一致';return}
 $backup=Join-Path $store ('runtime-backup-'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
 $null=New-Item -ItemType Directory -Path $backup
 Copy-Item -LiteralPath $source -Destination (Join-Path $backup 'source') -Recurse -Force
 Copy-Item -LiteralPath $dest -Destination (Join-Path $backup 'cache') -Recurse -Force
 foreach($tag in @('source','cache')){Test-RelayManifest (Join-Path $backup $tag)}
 # A previous installation may have used only its bundled profile. Keep
 # those bindings locally before replacing the template with the empty one.
 $localProfile=Join-Path $store 'profiles.json'
 if($Action -eq 'Update' -and !(Test-Path -LiteralPath $localProfile)){
   $previous=Join-Path $backup 'cache/profiles.json'
   $prior=(Get-Content -LiteralPath $previous -Raw -Encoding utf8 | ConvertFrom-Json)
   $next=(Get-Content -LiteralPath (Join-Path $plugin 'profiles.json') -Raw -Encoding utf8 | ConvertFrom-Json)
   if($prior.PSObject.Properties['providers'] -and $next.PSObject.Properties['providers'] -and
      @($prior.providers.PSObject.Properties).Count -gt 0 -and @($next.providers.PSObject.Properties).Count -eq 0){
     [IO.File]::Copy($previous,$localProfile,$false)
     Write-Host '已保留旧版站点配置到本机 profiles.json。'
   }
 }
 $applied=@()
 try{
   foreach($edit in $edits){
     if($edit.remove){
       [IO.File]::Delete($edit.file)
       $applied+=$edit
       continue
     }
     $temp=$edit.file+'.'+[guid]::NewGuid().ToString()+'.tmp'
     try{
       Copy-Item -LiteralPath $edit.input -Destination $temp
       [IO.File]::Move($temp,$edit.file,!$edit.added)
       $applied+=$edit
     }finally{if([IO.File]::Exists($temp)){[IO.File]::Delete($temp)}}
     if((Get-FileHash -LiteralPath $edit.file).Hash -ne (Get-FileHash -LiteralPath $edit.input).Hash){throw '更新校验失败'}
   }
   foreach($root in @($source,$dest)){Test-RelayManifest $root}
 }catch{
   foreach($edit in $applied){
     if($edit.added){[IO.File]::Delete($edit.file)}
     else{Copy-Item -LiteralPath (Join-Path $backup $edit.relative) -Destination $edit.file -Force}
   }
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
function Test-RelayNoLinks([string]$Path,[switch]$Recurse) {
 if(!(Test-Path -LiteralPath $Path)){return}
 $item=Get-Item -LiteralPath $Path -Force
 if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){
   throw "目录或文件含链接，停止同步：$Path"
 }
 if($Recurse -and $item.PSIsContainer -and @(Get-ChildItem -LiteralPath $Path -Recurse -Force -Attributes ReparsePoint).Count){
   throw "目录子树含链接，停止同步：$Path"
 }
}
function Sync-RelayAntigravity {
 $profileDir=[Environment]::GetFolderPath('UserProfile')
 $agRoot=Join-Path $profileDir '.gemini\config\plugins\relay-workers'
 if(!(Test-Path -LiteralPath $agRoot -PathType Container)){
   Write-Host '未检测到 Antigravity 插件目录，已跳过技能同步。'
   return
 }
 foreach($seg in @('.gemini','.gemini\config','.gemini\config\plugins','.gemini\config\plugins\relay-workers','.gemini\config\plugins\relay-workers\skills')){
   Test-RelayNoLinks (Join-Path $profileDir $seg)
 }
 $srcSkill=Join-Path $plugin 'skills\relay-workers'
 $skillsParent=Join-Path $agRoot 'skills'
 $dstSkill=Join-Path $skillsParent 'relay-workers'
 $bak=$null
 if(Test-Path -LiteralPath $dstSkill){
   Test-RelayNoLinks $dstSkill -Recurse
   $bak=Join-Path $store ('antigravity-skill-backup-'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8))
   $null=New-Item -ItemType Directory -Path $bak
   Copy-Item -LiteralPath $dstSkill -Destination (Join-Path $bak 'relay-workers') -Recurse
   Write-Host '已备份原 Antigravity 技能到' ([IO.Path]::GetFileName($bak))
 }
 if(!(Test-Path -LiteralPath $skillsParent -PathType Container)){
   $null=New-Item -ItemType Directory -Path $skillsParent
 }
 $suffix=[guid]::NewGuid().ToString('N').Substring(0,8)
 $stage=Join-Path $skillsParent ('.relay-workers-stage-'+$suffix)
 $oldStage=Join-Path $skillsParent ('.relay-workers-old-'+$suffix)
 $movedOld=$false
 try{
   Copy-Item -LiteralPath $srcSkill -Destination $stage -Recurse
   foreach($file in Get-ChildItem -LiteralPath $srcSkill -File -Recurse -Force){
     $rel=[IO.Path]::GetRelativePath($srcSkill,$file.FullName)
     $copied=Join-Path $stage $rel
     if((Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash -ne (Get-FileHash -Algorithm SHA256 -LiteralPath $copied).Hash){
       throw "Antigravity 技能校验失败 $rel"
     }
   }
   Test-RelayNoLinks $skillsParent
   if(Test-Path -LiteralPath $dstSkill){
     Test-RelayNoLinks $dstSkill -Recurse
     if((Get-Item -LiteralPath $dstSkill -Force).PSIsContainer){
       [IO.Directory]::Move($dstSkill,$oldStage)
       $movedOld=$true
     }else{
       Remove-Item -LiteralPath $dstSkill -Force
     }
   }
   [IO.Directory]::Move($stage,$dstSkill)
   if($movedOld -and (Test-Path -LiteralPath $oldStage)){
     Remove-Item -LiteralPath $oldStage -Recurse -Force -ErrorAction SilentlyContinue
   }
 }catch{
   if(Test-Path -LiteralPath $stage){Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue}
   if($movedOld -and !(Test-Path -LiteralPath $dstSkill) -and (Test-Path -LiteralPath $oldStage)){
     [IO.Directory]::Move($oldStage,$dstSkill)
   }
   throw
 }
 Write-Host '已同步 Antigravity 技能目录（保留 mcp_config.json 未改）。若更换了 server.mjs 目录，请在插件管理页核对。'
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
 foreach($entry in @('server.mjs','client.mjs')){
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
  $distro=([string]$env:RELAY_WSL_DISTRO).Trim()
  $locationFile=Join-Path $store 'storage.json'
  if(!$distro -and (Test-Path -LiteralPath $locationFile -PathType Leaf)){
    $saved=Get-Content -LiteralPath $locationFile -Raw -Encoding utf8 | ConvertFrom-Json
    if($saved.schema -ne 1 -or $saved.distro -isnot [string]){throw '请在工作台核对保存位置和 WSL 发行版'}
    $distro=$saved.distro.Trim()
  }
  $wslOptions=@()
  if($distro){
    if($distro -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._ -]{0,126}$'){throw 'RELAY_WSL_DISTRO 发行版名称无效'}
    $wslOptions=@('-d',$distro)
  }
  $linux=(@() | & wsl.exe @wslOptions --exec wslpath -u $plugin | Out-String).Trim()
  if($LASTEXITCODE -ne 0 -or !$linux.StartsWith('/') -or $linux -match '[\r\n]'){
    throw '无法定位 WSL 文件。请用 wsl.exe -l -q 检查发行版，并将 RELAY_WSL_DISTRO 设置为 Ubuntu amd64 发行版名称。'
  }
  & wsl.exe @wslOptions --exec /bin/bash "$linux/sandbox/setup.sh" @Groups
  if($LASTEXITCODE -ne 0){throw '构建隔离镜像失败。请检查 Ubuntu amd64 和 systemd，安装与运行时使用同一 RELAY_WSL_DISTRO。'}
  return
 }
}
$codex=Find-RelayCodex
$null=New-Item -ItemType Directory -Path $store -Force
Push-Location -LiteralPath $store
try{
 if($Action -in @('Upgrade','Rollback')){
   & (Join-Path $PSScriptRoot 'Switch-RelayVersion.ps1')
   if($SyncAntigravity -and $Action -eq 'Upgrade'){Sync-RelayAntigravity}
   elseif($SyncAntigravity -and $Action -eq 'Rollback'){Write-Host '已跳过 Antigravity 技能同步（回退时不把 2.6.0 技能覆写到旧版安装）。'}
   return
 }
 $cur=Read-RelayStatus
 if($Action -eq 'Remove'){
   Test-RelayOwned
   if($cur){Backup-RelayConfig;Invoke-RelayPlugin @('remove',$slot)}
   Backup-RelayConfig;Invoke-RelayPlugin @('marketplace','remove','relay-local-v2')
   Write-Host '已注销插件和市场。任务、凭据与隔离镜像保留。';return
 }
 $installed=[bool]($cur -and $cur.installed)
 $enabled=[bool]($cur -and $cur.enabled)
 if($Action -eq 'RestoreRuntime' -and !$installed){throw '未找到已安装的 2.0 插件。请先核对安装目录。'}
 if($Action -in @('Update','RestoreRuntime') -and $installed){
  Update-RelayRuntime
 }elseif($Action -in @('Install','Update') -and !$cur){
  if(Get-RelayMcp){throw '已有同名 MCP 注册，保留原配置。请先核对 codex mcp get relay-workers-v2 --json。'}
  # After relocation the data directories already exist on the selected
  # disk. Do not create misleading empty directories on the system drive.
  if(!(Test-Path -LiteralPath (Join-Path $store '.relay-storage-moved'))){
   $null=New-Item -ItemType Directory -Path (Join-Path $store 'inbox') -Force
   $null=New-Item -ItemType Directory -Path (Join-Path $store 'jobs') -Force
  }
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
  $installed=[bool]($cur -and $cur.installed)
  $enabled=[bool]($cur -and $cur.enabled)
 }
 $hashOK=$installed
 if($hashOK){
  Test-RelayOwned
  $expected=(Get-FileHash -LiteralPath "$plugin\SHA256SUMS").Hash
  foreach($root in @((Join-Path $catalog 'plugins\relay-workers'),$cache)){
   Test-RelayManifest $root
   if((Get-FileHash -LiteralPath "$root\SHA256SUMS").Hash -ne $expected){$hashOK=$false}
  }
 }
 $mcp=Test-RelayMcp
 [pscustomobject]@{Plugin=$slot;Installed=$installed;Enabled=$enabled;RuntimeMatch=$hashOK;McpEnabled=[bool]$mcp}
 if(-not($installed -and $enabled -and $hashOK -and $mcp)){throw '尚未通过正式插件检查。请核对安装版本、市场与缓存、插件启用状态和 MCP 实际启动目录及命令。'}
 if($SyncAntigravity){Sync-RelayAntigravity}
}finally{Pop-Location}
