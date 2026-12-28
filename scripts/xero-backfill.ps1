# Loads Xero history into the Pro project by calling the live sync a few months at a time.
# Safe to run again: each month is replaced, never doubled. Stops at the first real failure.
param(
  [string]$From = "2025-02-01",
  [string]$To = (Get-Date -Format "yyyy-MM-dd"),
  [string]$BaseUrl = "https://peckers-cashflow-pearl.vercel.app",
  [string]$EnvFile = (Join-Path $PSScriptRoot "..\.env.local"),
  [int]$MonthsPerCall = 3,
  [int]$RetrySeconds = 20
)
$ErrorActionPreference = "Stop"
# Windows PowerShell can default to TLS versions the live site refuses.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$line = Get-Content $EnvFile | Where-Object { $_ -match "^CRON_SECRET=" } | Select-Object -First 1
$secret = ($line -replace "^CRON_SECRET=", "").Trim().Trim([char]34)
if (-not $secret) { Write-Host "CRON_SECRET not found in $EnvFile"; exit 1 }

$inv = [Globalization.CultureInfo]::InvariantCulture
$cursor = [datetime]::ParseExact($From, "yyyy-MM-dd", $inv)
$end = [datetime]::ParseExact($To, "yyyy-MM-dd", $inv)
$tries = 0

while ($cursor -le $end) {
  $chunkEnd = (Get-Date -Year $cursor.Year -Month $cursor.Month -Day 1).Date.AddMonths($MonthsPerCall).AddDays(-1)
  if ($chunkEnd -gt $end) { $chunkEnd = $end }
  $f = $cursor.ToString("yyyy-MM-dd", $inv); $t = $chunkEnd.ToString("yyyy-MM-dd", $inv)
  $url = "$BaseUrl/api/cron/xero-sync?mode=backfill&from=$f&to=$t&parts=bills,bank_transactions,pnl"
  Write-Host -NoNewline "$f to $t ... "
  try {
    # A reused idle connection can be dead already, so open a new one each time.
    $r = Invoke-RestMethod -Uri $url -Headers @{ Authorization = "Bearer $secret" } -TimeoutSec 320 -DisableKeepAlive
  } catch {
    $res = $_.Exception.Response
    $code = if ($res) { [int]$res.StatusCode } else { 0 }
    $body = ""
    if ($res) { $body = (New-Object IO.StreamReader($res.GetResponseStream())).ReadToEnd() }
    $tries++
    # 0 = connection dropped, 409 = an earlier run is still going, 502-504 = gateway.
    if ($tries -le 6 -and (0, 409, 502, 503, 504) -contains $code) {
      Write-Host "no answer yet (code $code), trying again in $RetrySeconds seconds"
      Start-Sleep -Seconds $RetrySeconds
      continue
    }
    Write-Host "STOPPED (code $code)"
    if ($body) { Write-Host $body } else { Write-Host $_.Exception.Message }
    Write-Host "Everything before $f is saved. To carry on: scripts\xero-backfill.ps1 -From $f"
    exit 1
  }
  $tries = 0
  $c = $r.counts
  Write-Host "$($r.status): $($c.bills) bills, $($c.bank_transactions) bank transactions, $($c.pnl_periods) P&L periods"
  if ($r.status -eq "partial" -and $r.resumeFrom) { $cursor = [datetime]::ParseExact($r.resumeFrom, "yyyy-MM-dd", $inv) }
  else { $cursor = $chunkEnd.AddDays(1) }
}
Write-Host "FINISHED: Xero history is loaded up to $To."
