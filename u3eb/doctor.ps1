[CmdletBinding()]
param(
  [ValidateSet('Auto','2','4','8','16','32')]
  [string]$RamProfile = 'Auto',
  [switch]$Json,
  [switch]$Resolve
)

$ErrorActionPreference = 'SilentlyContinue'
$required = @('python', 'go', 'rustc', 'cargo', 'dlltool')
$optional = @('wsl')
$results = @()
$configPath = Join-Path $PSScriptRoot 'config.json'
$config = if (Test-Path -LiteralPath $configPath) { Get-Content -Raw $configPath | ConvertFrom-Json } else { [pscustomobject]@{} }

function Add-ToolResult {
  param([string]$Name, [bool]$Required, [string]$Command, [string]$Source, [string]$Version, [string]$Status, [string]$Repair)
  $script:results += [pscustomobject]@{
    name = $Name; required = $Required; command = $Command; source = $Source
    version = $Version; status = $Status; repair = $Repair
  }
}

function Find-Tool {
  param([string]$Name, [bool]$Required)
  $commands = @(Get-Command $Name -All -CommandType Application -ErrorAction SilentlyContinue)
  if ($commands.Count -eq 0) {
    $known = @()
    if ($Name -eq 'dlltool') {
      $known = @(
        'C:\msys64\ucrt64\bin\dlltool.exe',
        'C:\msys64\mingw64\bin\dlltool.exe',
        'C:\msys64\clang64\bin\dlltool.exe'
      )
    }
    $known = @($known | Where-Object { Test-Path -LiteralPath $_ })
    $commands = @($known | ForEach-Object { Get-Command $_ -ErrorAction SilentlyContinue })
  }
  if ($commands.Count -eq 0) {
    $repair = if ($Name -eq 'dlltool') { 'Add the selected MSYS2 bin directory only in the U3EB launch environment.' } else { "Install or expose $Name in the project environment." }
    Add-ToolResult $Name $Required $Name '' '' ($(if ($Required) {'MISSING'} else {'OPTIONAL_MISSING'})) $repair
    return
  }
  $allPaths = @($commands | ForEach-Object Source | Sort-Object -Unique)
  $effectiveCommands = @($commands | Where-Object { $_.Source -notmatch 'WindowsApps' })
  if ($Name -eq 'wsl' -and ($effectiveCommands | Where-Object Source -match '\\Program Files\\WSL\\wsl\.exe')) {
    $effectiveCommands = @($effectiveCommands | Where-Object Source -notmatch '\\Windows\\system32\\wsl\.exe')
  }
  if ($effectiveCommands.Count -eq 0) { $effectiveCommands = $commands }
  if ($Resolve -and $config.preferred_paths.$Name) {
    $preferred = [string]$config.preferred_paths.$Name
    $preferredCommand = $effectiveCommands | Where-Object { $_.Source -ieq $preferred }
    if ($preferredCommand) { $effectiveCommands = @($preferredCommand) }
  }
  $paths = @($effectiveCommands | ForEach-Object Source | Sort-Object -Unique)
  $ignoredAliases = @($allPaths | Where-Object { $_ -notin $paths })
  $command = $effectiveCommands | Where-Object { $_.Source -notmatch 'WindowsApps' } |
    Sort-Object @{Expression={ if ($Name -eq 'dlltool' -and $_.Source -match 'ucrt64') { 0 } elseif ($_.Source -match 'Python313|Program Files|\.cargo') { 1 } else { 2 } }} |
    Select-Object -First 1
  if (-not $command) { $command = $commands[0] }
  $versionFlag = switch ($Name) {
    'go' { 'version' }
    default { '--version' }
  }
  $rawVersion = @(& $command.Source $versionFlag 2>&1 | ForEach-Object { ($_.ToString() -replace [char]0, '').Trim() })
  $version = $rawVersion | Where-Object { $_ -match 'GNU|Python|go version|rustc|cargo|Windows version|WSL' } | Select-Object -First 1
  if (-not $version) { $version = $rawVersion | Where-Object { $_ } | Select-Object -Last 1 }
  $version = ([string]$version).Trim()
  if (-not $version) { $version = 'version unavailable' }
  $status = if ($paths.Count -gt 1) { 'OVERLAP' } else { 'FOUND' }
  $repair = if ($status -eq 'OVERLAP') { 'Select one executable through U3EB; do not merge duplicate tool paths silently.' } elseif ($ignoredAliases.Count -gt 0) { 'Canonical executable selected; Windows alias paths ignored.' } else { 'No action required.' }
  Add-ToolResult $Name $Required $Name ($paths -join '; ') $version $status $repair
}

foreach ($name in $required) { Find-Tool $name $true }
foreach ($name in $optional) { Find-Tool $name $false }

$duplicates = @($results | Where-Object { $_.status -eq 'OVERLAP' } | ForEach-Object name)
$requiredMissing = @($results | Where-Object { $_.required -and $_.status -eq 'MISSING' }).Count
$requiredOverlap = @($results | Where-Object { $_.required -and $_.status -eq 'OVERLAP' }).Count
$status = if ($requiredMissing -gt 0) { 'BLOCKED' } elseif ($requiredOverlap -gt 0) { 'OVERLAP_REVIEW' } else { 'READY' }
$report = [pscustomobject]@{
  bridge = 'Universal 3D Engine Bridge'
  short_name = 'U3EB'
  ram_profile = $RamProfile
  resolved = [bool]$Resolve
  status = $status
  required_missing = $requiredMissing
  overlap_names = $duplicates
  tools = $results
  policy = [pscustomobject]@{ mutates_system_path = $false; auto_install = $false; evidence_required = $true }
}

if ($Json) { $report | ConvertTo-Json -Depth 6 } else {
  Write-Host "U3EB · Universal 3D Engine Bridge" -ForegroundColor Cyan
  Write-Host "Status: $status | RAM profile: $RamProfile"
  $results | Format-Table name,status,version,source -AutoSize
  if ($status -eq 'BLOCKED') { Write-Host 'Required tool missing. See the repair column in -Json output.' -ForegroundColor Red }
  elseif ($status -eq 'OVERLAP_REVIEW') { Write-Host 'Tool overlap needs review; U3EB did not change PATH.' -ForegroundColor Yellow }
}

if ($status -eq 'READY') { exit 0 }
exit 1
