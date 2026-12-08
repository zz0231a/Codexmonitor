#Requires -Version 5
# 重启副屏桥接：结束正在运行的桥接，再经 WMI 用开机自启同一个启动器（start-bridge-hidden.vbs）拉起。
# 经 WMI 启动的桥接不挂在调用者的进程树下：从终端、编辑器或 Claude 里运行本脚本后，
# 关掉这些程序（或 Claude 桌面应用更新重启）都不会把桥接一起带走。
# 用法：powershell -File scripts\restart-bridge.ps1
$ErrorActionPreference = 'Stop'
$BridgeDir = Split-Path -Parent $PSScriptRoot
$Launcher = Join-Path $PSScriptRoot 'start-bridge-hidden.vbs'
$HealthUrl = 'http://127.0.0.1:8973/api/v1/health'

# 结束所有正在运行的桥接（包括从其他检出目录启动的，避免端口冲突）
$old = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'bridge\\src\\main\.ts' })
foreach ($p in $old) {
  Stop-Process -Id $p.ProcessId -Force
  Write-Output "已结束旧桥接进程 $($p.ProcessId)"
}
if ($old.Count -gt 0) { Start-Sleep -Seconds 1 }

$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine      = "wscript.exe //B //NoLogo `"$Launcher`""
  CurrentDirectory = $BridgeDir
}
if ($result.ReturnValue -ne 0) {
  Write-Output "启动失败：WMI 返回 $($result.ReturnValue)"
  exit 1
}

# 等健康检查回应。Codex 数据源都不可用时 health 返回 503，桥接本身仍算已启动。
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $health = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
    Write-Output "桥接已重启，健康检查：$($health.bridge)"
    exit 0
  } catch {
    if ($_.Exception.Response) {
      Write-Output "桥接已重启（健康检查返回 $([int]$_.Exception.Response.StatusCode)）"
      exit 0
    }
  }
}
Write-Output '15 秒内没有等到桥接响应，原因见 bridge\logs\bridge-*.err.log 与 startup-launcher.log'
exit 1
