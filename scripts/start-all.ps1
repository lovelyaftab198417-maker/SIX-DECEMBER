# Starts all local services for the Object Reconstruction Engine.
# Each service opens in its own window so logs stay visible.
# Safe to re-run: ports that are already listening are skipped.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Test-Port($port) {
    return [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

# Fresh random tokens per run; Go control and the Python worker share the worker token.
$apiToken = -join ((48..57) + (97..122) | Get-Random -Count 48 | ForEach-Object { [char]$_ })
$workerToken = -join ((48..57) + (97..122) | Get-Random -Count 48 | ForEach-Object { [char]$_ })

$jobs = @(
    @{
        Name = 'python-depth (8791)'
        Port = 8791
        File = "$root\.venv-unified\Scripts\python.exe"
        Args = @('scripts\depth_service.py')
        WorkDir = $root
    },
    @{
        Name = 'object-engine (8789)'
        Port = 8789
        File = "$root\target\debug\object-engine-service.exe"
        Args = @()
        WorkDir = $root
    },
    @{
        Name = 'ai-service (8790)'
        Port = 8790
        File = 'cmd.exe'
        Args = @('/c', "set LAB_WORKER_TOKEN=$workerToken&& cd /d `"$root\lab`" && `"$root\.venv-step6\Scripts\python.exe`" -m uvicorn ai_service:app --host 127.0.0.1 --port 8790")
        WorkDir = $root
    },
    @{
        Name = 'lab-control-go (8792)'
        Port = 8792
        File = 'cmd.exe'
        Args = @('/c', "set LAB_BIND=127.0.0.1:8792&& set LAB_AI_URL=http://127.0.0.1:8790&& set LAB_RUST_URL=http://127.0.0.1:8789&& set LAB_API_TOKEN=$apiToken&& set LAB_WORKER_TOKEN=$workerToken&& `"$root\lab\go-control\object-lab-control.exe`"")
        WorkDir = $root
    },
    @{
        Name = 'angular-web (4200)'
        Port = 4200
        File = 'cmd.exe'
        Args = @('/c', "cd /d `"$root\web`" && npm run start")
        WorkDir = $root
    }
)

foreach ($job in $jobs) {
    if (Test-Port $job.Port) {
        Write-Host "$($job.Name): already running on port $($job.Port) - skipped" -ForegroundColor Yellow
        continue
    }
    if (-not (Test-Path $job.File)) {
        Write-Host "$($job.Name): MISSING $($job.File) - skipped" -ForegroundColor Red
        continue
    }
    Start-Process -FilePath $job.File -ArgumentList $job.Args -WorkingDirectory $job.WorkDir
    Write-Host "$($job.Name): started" -ForegroundColor Green
}

Write-Host ''
Write-Host 'Ports:' -ForegroundColor Cyan
foreach ($port in 4200, 8789, 8790, 8791, 8792) {
    $state = if (Test-Port $port) { 'UP' } else { 'starting...' }
    Write-Host "  $port : $state"
}
Write-Host ''
Write-Host 'Angular app: http://127.0.0.1:4200'
Write-Host 'Tokens are random per run and only live inside these processes.'
