#Requires -Version 7
param(
  [ValidateSet('build','smoke','run','full','startup','soak','faults','report')][string]$Mode='smoke',
  [ValidateSet('chat','responses','messages','all')][string]$Protocol='all',
  [ValidateSet('sse','json','all')][string]$Wire='sse',
  [ValidateSet('demo','dense','long','tools','read','cancel','queue','parallel','all')][string]$Workload='demo',
  [ValidateSet(1,8,32)][int]$Concurrency=8,
  [ValidateRange(0,100000)][int]$Rate=0,
  [ValidateSet('bare','observed','desktop','all')][string]$Layer='observed',
  [string]$Directory
)
$ErrorActionPreference='Stop'
if($Mode -eq 'report'){
  if(!$Directory){throw '重算需要指定 -Directory'}
  node "$PSScriptRoot/bench/report.mjs" (Resolve-Path -LiteralPath $Directory).Path
  if($LASTEXITCODE){throw '重算失败'}
  return
}
if($Mode -in 'run','full','soak','startup' -or $Layer -eq 'desktop'){
  $other=Get-CimInstance Win32_Process | Where-Object {
    $_.ProcessId -ne $PID -and $_.CommandLine -match '(coding-agent|agent-hub)' -and
    $_.CommandLine -match 'bench[/\\.]|stress[/\\.]|perf[/\\.]'
  }
  if($other){throw '同机另有正式实验，当前不启动测量'}
}
if($Layer -eq 'desktop' -and ($Mode -notin 'run','smoke' -or $Workload -in 'queue','parallel','all')){
  throw '实窗测量只支持 run 或 smoke 下的单项 offline 负载'
}
if($Rate -and $Mode -notin 'run','smoke'){throw '指定目标请求速率仅适用于 run 和 smoke'}
go build -C "$PSScriptRoot/../gateway-go" -trimpath -o "$PSScriptRoot/gateway-go.exe" ./cmd/gateway
if($LASTEXITCODE){throw 'go build failed'}
if($Mode -eq 'build'){return}
if($Mode -eq 'soak' -and ($Protocol -notin 'all','chat' -or $Wire -ne 'sse' -or $Workload -ne 'demo')){
  throw '长稳模式固定轮转三协议流式与取消，请保留默认协议、模式和负载'
}
if(!$Directory){$Directory=Join-Path $PSScriptRoot ("out/"+$Mode+'-'+(Get-Date -Format 'yyyyMMdd-HHmmss'))}
$dir=(New-Item -ItemType Directory -Path $Directory).FullName
$cpu=Get-CimInstance Win32_Processor | Select-Object -First 1
$os=Get-CimInstance Win32_OperatingSystem
$files=git -C "$PSScriptRoot/../.." -c core.quotepath=false ls-files --cached --others --exclude-standard -- apps packages
$hashes=[ordered]@{}
foreach($file in $files){
  $hashes[$file]=(Get-FileHash -LiteralPath "$PSScriptRoot/../../$file").Hash
}
$hashes['gateway-go.exe']=(Get-FileHash -LiteralPath "$PSScriptRoot/gateway-go.exe").Hash
$nsh=if(Get-Command nsh.exe -ErrorAction SilentlyContinue){nsh -V}else{'unavailable'}
[ordered]@{
  mode=$Mode;protocol=$Protocol;wire=$Wire;workload=$Workload;concurrency=$Concurrency;layer=$Layer;rate=$Rate
  cores=$cpu.NumberOfLogicalProcessors;cpu=$cpu.Name;memoryKiB=$os.TotalVisibleMemorySize;os=$os.Version
  power=(powercfg /getactivescheme);node=(node -v);go=(go version);nsh=$nsh;host='local loopback'
  commit=(git -C $PSScriptRoot rev-parse HEAD);hashes=$hashes;sampleMs=200;started=(Get-Date -Format o)
}|ConvertTo-Json -Depth 5|Set-Content -LiteralPath "$dir/environment.json" -Encoding utf8
if($Layer -eq 'desktop'){
  & "$PSScriptRoot/desktop.ps1" measure -Directory $dir
  if(!(Test-Path -LiteralPath "$dir/display-complete.json")){throw '实窗未完成测量'}
}else{
  node "$PSScriptRoot/bench/run.mjs" $dir "$PSHOME/pwsh.exe"
}
if($LASTEXITCODE){throw "压测未通过，保留原始记录 $dir"}
node "$PSScriptRoot/bench/report.mjs" $dir
if($LASTEXITCODE){throw '汇总失败'}
Write-Output $dir
