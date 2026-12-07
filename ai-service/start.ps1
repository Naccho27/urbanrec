.\venv\Scripts\Activate.ps1
# Toma AI_SERVICE_KEY del .env del backend (la misma clave en los dos lados)
$envFile = Join-Path $PSScriptRoot '..\backend\.env'
if (Test-Path $envFile) {
    $line = Get-Content $envFile | Where-Object { $_ -match '^AI_SERVICE_KEY=' } | Select-Object -First 1
    if ($line) { $env:AI_SERVICE_KEY = $line.Substring('AI_SERVICE_KEY='.Length).Trim() }
}

# --host 127.0.0.1: solo acepta conexiones del mismo equipo (el backend).
# --reload es solo para desarrollo: en producción va sin --reload.
python -m uvicorn main:app --reload --host 127.0.0.1 --port 8000