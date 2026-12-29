#Requires -Version 7
param([string]$App,[string]$Ref,[string]$Result,[int]$Width,[int]$Height,[switch]$Live)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing.Common
if(!('QpaClient' -as [type])){
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class QpaClient {
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
 [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x,y; }
 [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h,out RECT r);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out RECT r);
 [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h,ref POINT p);
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int height,int flags);
 [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,uint msg,IntPtr w,IntPtr l);
}
"@
}
function Get-Controls {
 $origin=[QpaClient+POINT]::new()
 if(![QpaClient]::ClientToScreen($hwnd,[ref]$origin)){throw '客户区坐标无效'}
 $items=$root.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)
 foreach($item in $items){
  # 弹窗切换时 UIA 枚举中的旧控件可能已卸载，等待下一次查询。
  try{
   $state=$item.Current
   $b=$state.BoundingRectangle
   $role=$state.ControlType.ProgrammaticName
   if(!$role -or !$b -or $b.IsEmpty){continue}
   [pscustomobject]@{name=$state.Name;id=$state.AutomationId;role=$role.Split('.')[-1];rect=@(($b.X-$origin.x),($b.Y-$origin.y),$b.Width,$b.Height)}
  }catch [Windows.Automation.ElementNotAvailableException]{continue}
 }
}
function Find-Control([string]$Name,[int]$Timeout=3200){
 $timer=[Diagnostics.Stopwatch]::StartNew()
 do {
  $tree=@(Get-Controls)
  $match=@($tree|Where-Object { $_.name -ceq $Name -or $_.id -ceq $Name })
  if($match.Count){return $match[0]}
  Start-Sleep -Milliseconds 110
 }while($timer.ElapsedMilliseconds -lt $Timeout)
 $tree | ConvertTo-Json -Depth 5 |Set-Content -LiteralPath "$Result/$Width-missing.json" -Encoding utf8
 throw "找不到 $Name"
}
function Send-DeskMessage([int]$Code,[int]$Key,[int]$Point){
 if($desk.HasExited -or ![QpaClient]::PostMessage($hwnd,$Code,$Key,$Point)){throw "目标窗口已退出"}
}
function Invoke-Control([string]$Name){
 $control=Find-Control $Name
 $x,$y,$w,$h=$control.rect
 $px=[int]($x+$w/2)
 $py=[int]($y+$h/2)
 if($px -lt 0 -or $px -ge $cw -or $py -lt 0 -or $py -ge $ch){throw "$Name 在客户区外"}
 $point=$py*65536+$px
 Send-DeskMessage 0x200 0 $point
 Send-DeskMessage 0x201 1 $point
 Send-DeskMessage 0x202 0 $point
 Start-Sleep -Milliseconds 170
}
function Get-Frame {
 $b=[Drawing.Bitmap]::new($cw,$ch,[Drawing.Imaging.PixelFormat]::Format24bppRgb)
 $g=[Drawing.Graphics]::FromImage($b)
 $dc=$g.GetHdc()
 try{$ok=[QpaClient]::PrintWindow($hwnd,$dc,3)}finally{$g.ReleaseHdc($dc);$g.Dispose()}
 $stream=[IO.MemoryStream]::new()
 try {
  if(!$ok){throw 'PrintWindow 失败'}
  $b.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
  return ,$stream.ToArray()
 }finally{$stream.Dispose();$b.Dispose()}
}
function Save-Scene([string]$Name) {
 Send-DeskMessage 0x2a3 0 0
 Start-Sleep -Milliseconds 240
 $last=$null
 for($i=0;$i -lt 16;$i++){
  $image=Get-Frame
  $hash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($image))
  if($hash -eq $last){
   [IO.File]::WriteAllBytes("$Result/$Width-$Name.png",$image)
   @(Get-Controls)|ConvertTo-Json -Depth 6 |Set-Content -LiteralPath "$Result/$Width-$Name.json" -Encoding utf8
   return
  }
  $last=$hash
  Start-Sleep -Milliseconds 100
 }
 throw "$Name 客户区未稳定"
}
$profileDir=(New-Item -ItemType Directory -Path "$Result/profile-$Width-$([guid]::NewGuid())").FullName
$exe=(Resolve-Path -LiteralPath "$App/QoderDesk.exe").Path
$psi=[Diagnostics.ProcessStartInfo]::new($exe)
$psi.UseShellExecute=$false
$psi.WorkingDirectory=$App
$psi.Environment.Clear()
foreach($k in 'SystemRoot','WINDIR','PATH','ComSpec','SystemDrive'){$psi.Environment[$k]=[Environment]::GetEnvironmentVariable($k)}
foreach($k in 'TEMP','TMP','APPDATA','LOCALAPPDATA','HOME','USERPROFILE'){$psi.Environment[$k]=$profileDir}
$desk=[Diagnostics.Process]::Start($psi)
try{
 for($i=0;$i -lt 100;$i++){
  Start-Sleep -Milliseconds 180
  $desk.Refresh()
  if($desk.HasExited){throw "启动退出 $($desk.ExitCode)"}
  if($desk.MainWindowHandle -and $desk.MainWindowTitle -like "Qoder ·*"){break}
 }
 Start-Sleep -Milliseconds 900
 $desk.Refresh()
 $hwnd=$desk.MainWindowHandle
 if(!$hwnd -or $desk.Path -ne $exe){throw '无效窗口'}
 $root=[Windows.Automation.AutomationElement]::FromHandle($hwnd)
 if($root.Current.ProcessId -ne $desk.Id){throw '进程不匹配'}
 $dpi=[QpaClient]::GetDpiForWindow($hwnd)
 $cw=[int][math]::Round($Width*$dpi/96, [MidpointRounding]::AwayFromZero)
 $ch=[int][math]::Round($Height*$dpi/96, [MidpointRounding]::AwayFromZero)
 $box=[QpaClient+RECT]::new()
 $outer=[QpaClient+RECT]::new()
 for($j=0;$j -lt 4;$j++){
  if(![QpaClient]::GetClientRect($hwnd,[ref]$box) -or ![QpaClient]::GetWindowRect($hwnd,[ref]$outer)){throw '读取窗口失败'}
  if($box.Right -eq $cw -and $box.Bottom -eq $ch){break}
  if(![QpaClient]::SetWindowPos($hwnd,0,0,0,($cw+$outer.Right-$outer.Left-$box.Right),($ch+$outer.Bottom-$outer.Top-$box.Bottom),22)){throw '调整客户区失败'}
  Start-Sleep -Milliseconds 420
 }
 if($box.Right -ne $cw -or $box.Bottom -ne $ch -or [QpaClient]::GetDpiForWindow($hwnd) -ne $dpi){throw '尺寸或 DPI 不符'}
 @{exe=$exe;pid=$desk.Id;hwnd=$hwnd.ToInt64();dpi=$dpi;size=@($cw,$ch);build=(Get-FileHash -LiteralPath "$App/nsh/bundle.nshc").Hash;binary=(Get-FileHash -LiteralPath $exe).Hash} |ConvertTo-Json|Set-Content -LiteralPath "$Result/$Width-window.json" -Encoding utf8
 if($Live){
  Invoke-Control '管理服务'
  Invoke-Control 'port'
  foreach($key in @(35,8,8,8,8)){Send-DeskMessage 0x100 $key 1;Send-DeskMessage 0x101 $key 1}
  Send-DeskMessage 0x102 48 1
  Start-Sleep -Milliseconds 240
  Invoke-Control '启动离线'
  $null=Find-Control '一键验证' 15000
  Invoke-Control '一键验证'
  $null=Find-Control '已验证六种响应，并演示流内失败、截断和取消' 15000
  Save-Scene 'verify'
  Invoke-Control '关闭'
  $null=Find-Control '9 条'
  Save-Scene 'live'
  return
 }
 $scenes=Get-Content -LiteralPath "$Ref/scenes.json" -Encoding utf8 -Raw|ConvertFrom-Json
 foreach($s in $scenes){
  if($Width -notin $s.sizes){continue}
  if($Width -ne 1366 -and $s.id -eq 'routes'){Invoke-Control '关闭'}
  foreach($step in $s.steps){
   if($Width -le 900 -and $step -in '网关管理','请求追踪','模型路由','用量分析','Cloud Agents'){Invoke-Control '展开侧栏'}
   switch($step){
    '第二行' {Invoke-Control 'row1'}
    '失败筛选' {Invoke-Control '筛选状态';Invoke-Control '失败'}
    '协议叠加' {Invoke-Control '筛选协议';Invoke-Control 'Messages'}
    default {Invoke-Control $step}
   }
  }
  $null=Find-Control $s.expect 8000
  Save-Scene $s.id
  Write-Host "$Width $($s.id)"
 }
}finally{
 if(!$desk.HasExited){[void]$desk.CloseMainWindow();if(!$desk.WaitForExit(8500)){throw "本轮 $($desk.Id) 未关闭"}}
}
