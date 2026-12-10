[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [string]$FilePath,
  [Parameter(ValueFromRemainingArguments = $true, Position = 1)]
  [string[]]$ArgumentList
)

$ErrorActionPreference = 'Stop'
$config = Get-Content -Raw (Join-Path $PSScriptRoot 'config.json') | ConvertFrom-Json
$preferredDlltool = [string]$config.preferred_paths.dlltool
$preferredBin = Split-Path -Parent $preferredDlltool
if (-not (Test-Path -LiteralPath $preferredDlltool)) { throw "U3EB preferred dlltool missing: $preferredDlltool" }

# Child-process scope only: the parent shell and system PATH are unchanged.
$env:PATH = "$preferredBin;$env:PATH"
& $FilePath @ArgumentList
exit $LASTEXITCODE
