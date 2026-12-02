# 서버가 꺼져 있으면 숨겨서 띄우고, 주소창 없는 앱 창으로 연다.
$root = Split-Path $PSScriptRoot
$port = if ($env:PORT) { $env:PORT } else { 4177 }
function Test-Up { try { (New-Object Net.Sockets.TcpClient).Connect('127.0.0.1', [int]$port); $true } catch { $false } }
if (-not (Test-Up)) {
  Start-Process node -ArgumentList 'server.js' -WorkingDirectory $root -WindowStyle Hidden
  1..50 | ForEach-Object { if (-not (Test-Up)) { Start-Sleep -Milliseconds 200 } }
}
Start-Process msedge "--app=http://127.0.0.1:$port"
