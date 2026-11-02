param(
  [Parameter(Mandatory=$true)][string]$Output,
  [Parameter(Mandatory=$true)][ValidateRange(1,604800)][int]$DurationSeconds
)
$ErrorActionPreference = 'Stop'
$Started = [DateTimeOffset]::UtcNow
$Temporary = "$Output.pending"
while (([DateTimeOffset]::UtcNow - $Started).TotalSeconds -lt $DurationSeconds) {
  $Memory = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
  $Sample = [ordered]@{
    at_ms = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    committed_bytes = [int64]$Memory.CommittedBytes
    commit_limit_bytes = [int64]$Memory.CommitLimit
    available_bytes = [int64]$Memory.AvailableBytes
  }
  [System.IO.File]::WriteAllText($Temporary, ($Sample | ConvertTo-Json -Compress), [System.Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $Temporary -Destination $Output -Force
  Start-Sleep -Seconds 5
}
