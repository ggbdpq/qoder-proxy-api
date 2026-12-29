#Requires -Version 7
param([ValidateSet('check','test','windows','run','package','verify','measure')][string]$Mode='run',[switch]$TsOnly,[string]$Directory)
$ErrorActionPreference='Stop'
Push-Location -LiteralPath $PSScriptRoot
$oldPath=$env:PATH
$oldTemp=$env:TEMP
$oldTmp=$env:TMP
$oldDual=$env:QPA_DUAL
$stage=$null
try {
  $node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
  if ($Mode -in 'windows','measure'){
    $other=Get-CimInstance Win32_Process | Where-Object {
      $_.ProcessId -ne $PID -and $_.CommandLine -match '(coding-agent|agent-hub)' -and
      $_.CommandLine -match 'bench[/\\.]|stress[/\\.]|perf[/\\.]'
    }
    if($other){throw '同机另有正式实验，实窗验证须错峰'}
  }
  if ($Mode -in 'verify','windows','run' -and !$TsOnly){
    go build -C ../gateway-go -trimpath -o "$PSScriptRoot/gateway-go.exe" ./cmd/gateway
    if($LASTEXITCODE){throw 'Go 编译失败'}
    $env:QPA_DUAL='1'
  }
  if ($Mode -eq 'verify') {
    & $node --test ./test/*.test.mjs
    if($LASTEXITCODE){throw '离线回归失败'}
    return
  }
  $rust=Get-Command rustc.exe -ErrorAction SilentlyContinue
  $env:PATH=($oldPath -split ';'|Where-Object {$_ -and !(Test-Path -LiteralPath "$_/cargo.exe")}) -join ';'
  if($Mode -eq 'check'){
    nsh check . --tsc (Resolve-Path -LiteralPath ../gateway/node_modules/.bin/tsc.cmd).Path
    if($LASTEXITCODE){throw 'NSH 类型检查失败'}
    return
  }
  $buildName="build-$([guid]::NewGuid())"
  $stage=(New-Item -ItemType Directory -Path ".nsh/$buildName").FullName
  $manifest=Get-Content -LiteralPath nsh.json -Raw -Encoding utf8 | ConvertFrom-Json
  Copy-Item -LiteralPath Console.tsx,metrics.ts,Visual.tsx -Destination $stage
  if($Mode -eq 'package'){
    # Windows 更新 PE 资源时临时文件须与产物同盘。保留 rustup 的 rustc 入口供链接器定位。
    $env:TEMP=$stage
    $env:TMP=$stage
    if($rust -and (Test-Path -LiteralPath (Join-Path (Split-Path $rust.Source) rustup.exe))){
      Copy-Item -LiteralPath $rust.Source -Destination $stage
      $env:PATH="$stage;$env:PATH"
    }
    $backend=New-Item -ItemType Directory -Path "$stage/apps/gateway/scripts" -Force
    $desktop=New-Item -ItemType Directory -Path "$stage/apps/desktop-nsh" -Force
    Copy-Item -LiteralPath App.tsx,$node -Destination $stage
    Copy-Item -LiteralPath ../gateway/src,../gateway/package.json -Destination "$stage/apps/gateway" -Recurse
    Copy-Item -LiteralPath ../gateway/scripts/desktop.ts,../gateway/scripts/adapter.ts -Destination $backend
    Copy-Item -LiteralPath console.mjs,host.mjs,offline.mjs -Destination $desktop
    if(!$TsOnly){
      go build -C ../gateway-go -trimpath -o "$desktop/gateway-go.exe" ./cmd/gateway
      if($LASTEXITCODE){throw 'Go 编译失败'}
    }
    $manifest|Add-Member -NotePropertyName assets -NotePropertyValue @('apps','node.exe')
  } else {
    $manifest.capabilities|Add-Member -NotePropertyName process -NotePropertyValue @{execute=@($node)}
    $scriptPath="$PSScriptRoot\console.mjs"
    if($Mode -eq 'windows' -and !$TsOnly){$scriptPath="$PSScriptRoot\test\windows.mjs"}
    if($Mode -eq 'measure'){
      $scriptPath="$stage\screen.mjs"
      $source=([uri]"$PSScriptRoot\bench\screen.mjs").AbsoluteUri
      $argsJson=ConvertTo-Json -InputObject @($Directory,"$PSHOME/pwsh.exe") -Compress
      "import { display } from '$source'; display(...$argsJson);"|Set-Content -LiteralPath $scriptPath -Encoding utf8
    }
    $entry=(Get-Content -LiteralPath App.tsx -Raw -Encoding utf8).Replace('"asset:/node.exe"',"{"+($node|ConvertTo-Json)+"}").Replace('"asset:/apps/desktop-nsh/console.mjs"',"{"+($scriptPath|ConvertTo-Json)+"}")
    if($Mode -eq 'windows'){$entry=$entry.Replace('<Console ','<Console testing ')}
    if($Mode -eq 'measure'){$entry=$entry.Replace('<Console ','<Console testing monitor ')}
    $entry|Set-Content -LiteralPath "$stage/App.tsx" -Encoding utf8
  }
  $manifest|ConvertTo-Json -Depth 10|Set-Content -LiteralPath "$stage/nsh.json" -Encoding utf8
  switch($Mode){
    'run' {nsh run $stage --target windows --release}
    'measure' {
      nsh run $stage --target windows --release --background --fps 2>&1 |
        Where-Object {$_ -match 'nsh::fps'}|Set-Content -LiteralPath "$Directory/fps.txt" -Encoding utf8
    }
    'package' {
      $out=Join-Path $PSScriptRoot ("out/"+(Get-Date -Format 'yyyyMMdd-HHmmss'))
      nsh package $stage --target windows --out $out
      if(!$LASTEXITCODE){
        $kind=if($TsOnly){'ts'}else{'dual'}
        $unpacked=Join-Path $stage 'verify'
        Expand-Archive -LiteralPath "$out/QoderDesk.zip" -DestinationPath $unpacked
        $bundle=Get-ChildItem -LiteralPath $unpacked -Recurse -File -Filter bundle.nshc | Select-Object -First 1
        if(!$bundle){throw '压缩包缺少 NSH 入口'}
        $env:TEMP=$oldTemp
        $env:TMP=$oldTmp
        & $node test/package.mjs (Join-Path $bundle.DirectoryName 'assets') $kind
        if($LASTEXITCODE){throw '包内进程验证失败'}
        Get-FileHash -LiteralPath "$out/QoderDesk.zip"|Format-List
      }
    }
    default {
      $spec=Get-Content -LiteralPath ./test/window.template -Raw -Encoding utf8
      $options=@()
      if($Mode -eq 'windows'){
        $options=@('--target','windows','--release','--fps','-v')
        [void](New-Item -ItemType Directory -Path out -Force)
      } else {
        # 无桌面宿主时没有进程权限，用本次真实离线进程的观测快照驱动组件。
        $snapshot=& $node ./test/snapshot.mjs
        if($LASTEXITCODE){throw '生成测试快照失败'}
        $fixture=(Get-Content -LiteralPath test/fixture.template -Encoding utf8 -Raw).Replace('SNAPSHOTS',$snapshot)
        $fixture|Set-Content -LiteralPath "$stage/App.tsx" -Encoding utf8
        $spec=$spec -replace '(?m)^.*app\.screenshot.*$','' -replace '(?s)// WINDOWS_ONLY.*?// WINDOWS_END',''
      }
      if($TsOnly){$spec=$spec -replace '(?s)// WINDOWS_ONLY.*?// WINDOWS_END',''}
      $spec|Set-Content -LiteralPath "$stage/window.test.tsx" -Encoding utf8
      nsh test "$stage/window.test.tsx" @options
    }
  }
  if($LASTEXITCODE){throw "NSH $Mode 失败"}
} finally {
  $env:PATH=$oldPath
  $env:TEMP=$oldTemp
  $env:TMP=$oldTmp
  $env:QPA_DUAL=$oldDual
  Pop-Location
  # 只回收本次创建的临时副本，保留 out 下的历史包和报告。
  if($stage -and (Test-Path -LiteralPath $stage)){
    $resolved=(Resolve-Path -LiteralPath $stage).Path
    if($resolved -eq (Join-Path $PSScriptRoot ".nsh" $buildName) -and
      !(Get-Item -LiteralPath "$PSScriptRoot/.nsh").LinkType -and !(Get-Item -LiteralPath $resolved).LinkType){
      Remove-Item -LiteralPath $resolved -Recurse -Force
    }
  }
}
