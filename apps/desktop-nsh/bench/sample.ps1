param([string]$Ids)
$ErrorActionPreference='Stop'
$targets=foreach($number in $Ids.Split(',')){[Diagnostics.Process]::GetProcessById([int]$number)}
$timer=[Diagnostics.Stopwatch]::StartNew()
$next=0
while($true){
  $at=$timer.Elapsed.TotalMilliseconds
  $rows=foreach($proc in $targets){
    $proc.Refresh()
    if($proc.HasExited){return}
    [ordered]@{pid=$proc.Id;cpu=$proc.TotalProcessorTime.TotalMilliseconds;private=$proc.PrivateMemorySize64
      ws=$proc.WorkingSet64;handles=$proc.HandleCount;threads=$proc.Threads.Count}
  }
  $record=@{at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();processes=@($rows);cost=$timer.Elapsed.TotalMilliseconds-$at}
  [Console]::WriteLine(($record|ConvertTo-Json -Depth 4 -Compress))
  $next+=200
  Start-Sleep -Milliseconds ([Math]::Max(1.0,$next-$timer.Elapsed.TotalMilliseconds))
}
