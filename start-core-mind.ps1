[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$cargo = (Get-Command cargo -ErrorAction Stop).Source
$localPython = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
$python = if (Test-Path -LiteralPath $localPython) { $localPython } else { (Get-Command python -ErrorAction Stop).Source }
& $python -c 'import PIL'
if ($LASTEXITCODE -ne 0) {
    throw 'Activate the project Python environment with Pillow installed, then run the launcher again.'
}
if (-not $env:BLENDER_EXE -and -not (Get-Command blender -ErrorAction SilentlyContinue)) {
    $installed = Get-ChildItem -Path (Join-Path $env:ProgramFiles 'Blender Foundation\Blender*\blender.exe') -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $installed) { throw 'Set BLENDER_EXE to the full path of blender.exe (Blender 4.x or later).' }
    $env:BLENDER_EXE = $installed.FullName
}

$engineHealth = 'http://127.0.0.1:8789/api/health'
function Test-RustEngine {
    try {
        $service = Invoke-RestMethod -Uri $engineHealth -TimeoutSec 2
        return ($service.status -eq 'ok' -and $service.engine -eq 'object-reconstruction')
    } catch {
        return $false
    }
}

$engine = $null
$ai = $null
try {
    $env:OTEL_TRACES_EXPORTER = 'none'
    if (-not (Test-RustEngine)) {
        Write-Host 'Building the Rust engine. The first build can take several minutes.'
        & $cargo build --release --locked -p object-engine-service
        if ($LASTEXITCODE -ne 0) { throw 'Rust engine build failed. See the Cargo output above.' }
        $env:OBJECT_ENGINE_BIND = '127.0.0.1:8789'
        $binary = Join-Path $PSScriptRoot 'target\release\object-engine-service.exe'
        $engine = Start-Process -FilePath $binary -WindowStyle Hidden -PassThru
        for ($attempt = 0; $attempt -lt 12 -and -not (Test-RustEngine); $attempt++) {
            if ($engine.HasExited) { throw 'The Rust engine exited before it became ready.' }
            Start-Sleep -Milliseconds 500
        }
        if (-not (Test-RustEngine)) { throw 'The Rust engine did not become ready on port 8789.' }
    }
    $env:OBJECT_ENGINE_URL = 'http://127.0.0.1:8789'
    if ($env:OPENAI_API_KEY -and -not $env:CORE_MIND_AI_URL) {
        & $python -c "import sys; sys.path.insert(0, 'lab'); import ai_service, uvicorn"
        if ($LASTEXITCODE -eq 0) {
            $env:LAB_WORKER_TOKEN = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
            $env:CORE_MIND_AI_URL = 'http://127.0.0.1:8791'
            $ai = Start-Process -FilePath $python -ArgumentList '-m', 'uvicorn', 'ai_service:app', '--app-dir', 'lab', '--host', '127.0.0.1', '--port', '8791' -WindowStyle Hidden -PassThru
        } else {
            Write-Host 'Image mode is ready. Install the Python dependencies in lab\requirements.txt to enable prompt mode.'
        }
    }
    Write-Host 'Open http://127.0.0.1:8792/ on this PC. Keep this PowerShell window open.'
    & $python scripts/core_mind_bridge.py
    if ($LASTEXITCODE -ne 0) { throw 'The Core Mind bridge exited with an error.' }
} finally {
    if ($ai -and -not $ai.HasExited) { Stop-Process -Id $ai.Id }
    if ($engine -and -not $engine.HasExited) { Stop-Process -Id $engine.Id }
}
