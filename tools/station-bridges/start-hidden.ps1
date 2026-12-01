# MaindHealth - bridges en segundo plano (sin ventanas).
# Oximetro :3927 | ECG :3928 | Impresora :3929 | Bascula :3930 | Presion :3931 | Monitor LAN :3932 | K3 Pro :3933

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$LogDir = Join-Path $env:LOCALAPPDATA "MaindHealth\logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Get-NodeExe {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw "No se encontro node en PATH. Instala Node.js LTS."
}

function Stop-ListenersOnPort([int]$Port) {
  try {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
      if ($c.OwningProcess -and $c.OwningProcess -gt 0) {
        Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
      }
    }
  } catch {}
}

function Start-Bridge {
  param(
    [string]$Name,
    [string]$WorkDir,
    [string]$Script,
    [hashtable]$EnvVars,
    [int]$Port,
    [string]$LogName
  )

  $scriptPath = Join-Path $WorkDir $Script
  if (-not (Test-Path $scriptPath)) {
    Write-Host "[skip] $Name - no existe $scriptPath"
    return
  }

  Stop-ListenersOnPort $Port
  Start-Sleep -Milliseconds 400

  $node = Get-NodeExe
  $logOut = Join-Path $LogDir "$LogName.out.log"
  $logErr = Join-Path $LogDir "$LogName.err.log"
  $wrapper = Join-Path $LogDir "run-$LogName.cmd"

  $lines = @()
  $lines += "@echo off"
  $lines += "cd /d `"$WorkDir`""
  foreach ($k in $EnvVars.Keys) {
    $lines += "set $k=$($EnvVars[$k])"
  }
  $lines += "`"$node`" `"$Script`" >> `"$logOut`" 2>> `"$logErr`""
  Set-Content -Path $wrapper -Value ($lines -join "`r`n") -Encoding ASCII

  $proc = Start-Process -FilePath "cmd.exe" `
    -ArgumentList @("/c", "`"$wrapper`"") `
    -WindowStyle Hidden `
    -PassThru

  Write-Host "[ok] $Name fondo pid=$($proc.Id) port=$Port"
}

function Start-ExeBridge {
  param(
    [string]$Name,
    [string]$ExePath,
    [int]$Port,
    [string]$LogName
  )

  if (-not (Test-Path $ExePath)) {
    Write-Host "[skip] $Name - no existe $ExePath"
    return
  }

  Stop-ListenersOnPort $Port
  Start-Sleep -Milliseconds 400

  $logOut = Join-Path $LogDir "$LogName.out.log"
  $logErr = Join-Path $LogDir "$LogName.err.log"
  $proc = Start-Process -FilePath $ExePath `
    -WorkingDirectory (Split-Path $ExePath) `
    -WindowStyle Hidden `
    -RedirectStandardOutput $logOut `
    -RedirectStandardError $logErr `
    -PassThru

  Write-Host "[ok] $Name fondo pid=$($proc.Id) port=$Port"
}

Write-Host "Iniciando bridges MaindHealth (ocultos)..."

Start-Bridge -Name "oximetro" `
  -WorkDir (Join-Path $Root "cms50dplus-bridge") `
  -Script "server.mjs" `
  -EnvVars @{ CMS50_PORT = "COM4"; BRIDGE_PORT = "3927" } `
  -Port 3927 `
  -LogName "oximetro"

Start-Bridge -Name "ecg" `
  -WorkDir (Join-Path $Root "ecg-bridge") `
  -Script "server.mjs" `
  -EnvVars @{
    ECG_BRIDGE_PORT = "3928"
    ECG_MD100C_ADDRESS = "FB:1E:E4:A4:03:00"
    ECG_CAPTURE = "1"
    ECG_CAPTURE_HEX = "1"
  } `
  -Port 3928 `
  -LogName "ecg"

Start-Bridge -Name "impresora" `
  -WorkDir (Join-Path $Root "station-print-bridge") `
  -Script "server.mjs" `
  -EnvVars @{ STATION_PRINT_PORT = "3929" } `
  -Port 3929 `
  -LogName "impresora"

Start-Bridge -Name "bascula" `
  -WorkDir (Join-Path $Root "hw701-scale-bridge") `
  -Script "server.mjs" `
  -EnvVars @{ HW701_PORT = "COM7"; HW701_BAUD = "4800"; BRIDGE_PORT = "3930" } `
  -Port 3930 `
  -LogName "bascula"

Start-Bridge -Name "presion" `
  -WorkDir (Join-Path $Root "u90b-bridge") `
  -Script "server.mjs" `
  -EnvVars @{
    BP_BRIDGE_PORT = "3931"
    U90B_ADDRESS = "23:51:D6:CE:70:BB"
  } `
  -Port 3931 `
  -LogName "presion"

Start-Bridge -Name "monitor-lan" `
  -WorkDir (Join-Path $Root "cms-lan-bridge") `
  -Script "server.mjs" `
  -EnvVars @{ CMS_LAN_BRIDGE_PORT = "3932" } `
  -Port 3932 `
  -LogName "cms-lan"

# El FT95 viejo usa HttpListener (PID sistema); matar el exe por nombre.
Get-Process -Name "Ft95Bridge" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 400

$k3py = $null
foreach ($ver in @("314", "313", "312", "311", "310")) {
  $cand = Join-Path $env:LOCALAPPDATA "Programs\Python\Python$ver\python.exe"
  if (Test-Path $cand) { $k3py = $cand; break }
}

$thermoEnv = @{
  K3PRO_BRIDGE_PORT = "3933"
  K3PRO_PORT = "COM8"
  K3PRO_BAUD = "115200"
}
if ($k3py) { $thermoEnv["K3PRO_PYTHON"] = $k3py }

Start-Bridge -Name "termometro" `
  -WorkDir (Join-Path $Root "k3pro-bridge") `
  -Script "server.mjs" `
  -EnvVars $thermoEnv `
  -Port 3933 `
  -LogName "k3pro"

Start-Sleep -Seconds 2

function Test-Health([string]$Url) {
  try {
    $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3
    return [string]$r.StatusCode
  } catch {
    return "FAIL"
  }
}

Write-Host ""
Write-Host "Salud:"
Write-Host ("  oximetro  3927 = " + (Test-Health "http://127.0.0.1:3927/health"))
Write-Host ("  ecg       3928 = " + (Test-Health "http://127.0.0.1:3928/health"))
Write-Host ("  impresora 3929 = " + (Test-Health "http://127.0.0.1:3929/health"))
Write-Host ("  bascula   3930 = " + (Test-Health "http://127.0.0.1:3930/health"))
Write-Host ("  presion   3931 = " + (Test-Health "http://127.0.0.1:3931/health"))
Write-Host ("  monitor   3932 = " + (Test-Health "http://127.0.0.1:3932/health"))
Write-Host ("  k3pro     3933 = " + (Test-Health "http://127.0.0.1:3933/health"))
Write-Host ""
Write-Host "Logs: $LogDir"
Write-Host "Puedes cerrar esta ventana. Los servicios siguen corriendo."
