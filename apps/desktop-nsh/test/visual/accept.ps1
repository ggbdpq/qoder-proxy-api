#Requires -Version 7
param([string]$Prototype="$HOME/Downloads/qoder-proxy-api-preview.html",[string]$LockedReference,[string]$Package)
$ErrorActionPreference='Stop'
Push-Location -LiteralPath "$PSScriptRoot/../.."
$oldPath=$env:PATH
$oldModules=$env:NODE_PATH
try{
 $run=(New-Item -ItemType Directory -Path "out/acceptance/$(Get-Date -Format 'yyyyMMdd-HHmmss-fff')" -Force).FullName
 Write-Host "验收记录 $run"
 $ref=(New-Item -ItemType Directory -Path "$run/ref").FullName
 if(!(Test-Path -LiteralPath $Prototype)){
  $found=@(Get-ChildItem -LiteralPath ../.. -Recurse -File -Filter qoder-proxy-api-preview.html)
  if($found.Count -ne 1){throw "无法确定原型 $($found.FullName)"}
  $Prototype=$found[0].FullName
 }
 $hash=(Get-FileHash -LiteralPath $Prototype).Hash
 if($hash -ne 'D581848F65C9D5C9A5E9FBFED220A59619B7EC293A0A9BE1939ACB114AA6A19B'){throw "HTML 已变化，请复核场景。$hash"}
 if(!(Get-Command nsh -ErrorAction SilentlyContinue)){$env:PATH="$env:TEMP\tcode-nsh-0111\cli\nsh\bin;$env:PATH"}
 $modules="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules"
 if(Test-Path -LiteralPath "$modules/playwright"){$env:NODE_PATH="$modules;$oldModules"}
 git status --porcelain=v1 -uall |Set-Content -LiteralPath "$run/status.txt" -Encoding utf8
 if((git remote get-url origin) -notmatch '[/:\x5c]qoder-proxy-api(\.git)?$'){throw '当前仓库不匹配'}
 if(!(Test-Path -LiteralPath App.tsx)){throw '缺少桌面入口'}
 if($Package){
  $zip=(Resolve-Path -LiteralPath $Package).Path
 }else{
  $before=@(Get-ChildItem -LiteralPath out -Directory|Select-Object -ExpandProperty FullName)
  ./desktop.ps1 package *> "$run/package.log"
  $packages=@(Get-ChildItem -LiteralPath out -Directory|Where-Object {$_.FullName -notin $before -and (Test-Path -LiteralPath "$($_.FullName)/QoderDesk.zip")})
  if($packages.Count -ne 1){throw '未找到唯一新生成的包'}
  $zip="$($packages[0].FullName)/QoderDesk.zip"
 }
 $zipHash=(Get-FileHash -LiteralPath $zip).Hash
 Expand-Archive -LiteralPath $zip -DestinationPath "$run/live"
 $app="$run/live/QoderDesk"
 # 单实例应用改用专属名称，避免唤醒已有用户窗口。EXE 和 bundle 保持原字节。
 $cfg="$app/nsh/app.json"
 $m=Get-Content -LiteralPath $cfg -Raw -Encoding UTF8|ConvertFrom-Json
 $m.singleInstance=$false
 $m.id="dev.qpa.acceptance"
 $m|ConvertTo-Json|Set-Content -LiteralPath $cfg -Encoding UTF8
 & "$PSScriptRoot/window.ps1" -App $app -Ref $ref -Result "$run/live" -Width 1102 -Height 812 -Live
 $dpi=(Get-Content -LiteralPath "$run/live/1102-window.json" -Encoding utf8 -Raw|ConvertFrom-Json).dpi
 $manifest=@{prototype=$Prototype;sha256=$hash;head=(git rev-parse HEAD);branch=(git branch --show-current);node=(node -v);nsh=(nsh --version);go=(go version);pwsh=$PSVersionTable.PSVersion.ToString();playwright=(node -p "require('playwright/package.json').version");dpi=$dpi;zip=$zip;zipHash=$zipHash;seed=471;clock=1798526400000;masks=@()}
 $manifest|ConvertTo-Json|Set-Content -LiteralPath "$run/environment.json" -Encoding utf8
 if($LockedReference){
  $lock=Import-Csv -LiteralPath "$LockedReference/lock.csv"
  foreach($file in $lock){
   $source=Join-Path "$LockedReference/ref" (Split-Path -Leaf $file.Path)
   if((Get-FileHash -LiteralPath $source).Hash -ne $file.Hash){throw '复用的原型基线发生变化'}
   Copy-Item -LiteralPath $source -Destination $ref
  }
 }else{
  node "$PSScriptRoot/reference.cjs" $Prototype $ref $dpi
  if($LASTEXITCODE){throw '基准抓取失败'}
 }
 Get-ChildItem -LiteralPath $ref -File |Get-FileHash |Export-Csv -LiteralPath "$run/lock.csv" -Encoding utf8
 $copy="$run/sample"
 Copy-Item -LiteralPath $app -Destination $copy -Recurse
 $ipc="$copy/nsh/assets/apps/desktop-nsh"
 Copy-Item -LiteralPath "$PSScriptRoot/sample.mjs" -Destination "$ipc/console.mjs" -Force
 Copy-Item -LiteralPath "$ref/sample.json" -Destination $ipc
 $passed=0
 foreach($round in 'first','second'){
  $folder=(New-Item -ItemType Directory -Path "$run/$round").FullName
  foreach($size in @(@(1366,900),@(1102,812),@(800,720))){
   try{
    & "$PSScriptRoot/window.ps1" -App $copy -Ref $ref -Result $folder -Width $size[0] -Height $size[1]
   }catch{ $_.Exception.Message|Add-Content -LiteralPath "$folder/errors.log" -Encoding utf8 }
  }
  node "$PSScriptRoot/compare.cjs" $ref $folder
  if($LASTEXITCODE -eq 0){$passed++}
  foreach($file in Import-Csv -LiteralPath "$run/lock.csv"){
   if((Get-FileHash -LiteralPath $file.Path).Hash -ne $file.Hash){throw '原型基线发生变化'}
  }
  foreach($file in 'QoderDesk.exe','nsh/bundle.nshc'){
   if((Get-FileHash -LiteralPath "$app/$file").Hash -ne (Get-FileHash -LiteralPath "$copy/$file").Hash){throw "界面构建不一致 $file"}
  }
 }
 if((Get-FileHash -LiteralPath $Prototype).Hash -ne $hash -or (Get-FileHash -LiteralPath $zip).Hash -ne $zipHash){throw '原型或便携包已变化'}
 node "$PSScriptRoot/report.cjs" $run first second
 if($LASTEXITCODE){throw '报告生成失败'}
 if($dpi -ne 120){Write-Warning "未完成验证 Windows 125%（实际窗口 $dpi DPI）"}
 if($passed -ne 2 -or $dpi -ne 120){throw "验收未通过。报告 $run/index.html"}
}finally{
 $env:PATH=$oldPath
 $env:NODE_PATH=$oldModules
 Pop-Location
}
