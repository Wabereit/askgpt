#Requires -Version 5.1
<#
.SYNOPSIS
  AskGPT - Windows uninstaller.

.DESCRIPTION
  Removes the relay, Edge extension files, DSH global plugin, the global
  cordis.patch.yml registration added by install.ps1 and (unless -SkipConnector)
  the optional connector adapter. Backups are kept under
  %USERPROFILE%\.dsh\.chatgpt-bridge-backup so changes can be reverted.

.PARAMETER DshHome
  DSH data directory. Default: %USERPROFILE%\.dsh.

.PARAMETER RestoreBackup
  Restore cordis.patch.yml and any pre-existing plugin/connector directories
  from the install-time backup instead of only removing the added entries.

.PARAMETER KeepConfig
  Keep %USERPROFILE%\.dsh\chatgpt-commander-bridge\config.json (your chosen
  conversation) while removing the rest of the bridge files.

.PARAMETER SkipConnector
  Do not touch the optional %USERPROFILE%\.dsh\connectors\chatgpt directory
  or the Connector custom agent.

.PARAMETER UnregisterConnector
  If Node.js and Agents Anywhere Connector are present, run register.mjs remove
  before deleting the adapter. Off by default; the Connector configuration is
  never changed implicitly.

.PARAMETER Force
  Proceed even when the installer manifest is missing (manual install).
#>
[CmdletBinding()]
param(
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [switch]$RestoreBackup,
  [switch]$KeepConfig,
  [switch]$SkipConnector,
  [switch]$UnregisterConnector,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

function Write-Utf8NoBom {
  param([string]$Path, [string]$Text)
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $encoding)
}

function Read-Utf8 {
  param([string]$Path)
  return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

function Backup-IfExists {
  param([string]$Source, [string]$BackupDir, [string]$Name)
  if (Test-Path -LiteralPath $Source) {
    $dest = Join-Path $BackupDir $Name
    Copy-Item -LiteralPath $Source -Destination $dest -Recurse -Force
    return $dest
  }
  return $null
}

function Remove-BridgeEntryFallback {
  param([string]$Text)
  $lines = New-Object System.Collections.Generic.List[string]
  foreach ($line in ($Text -split "`n")) { $lines.Add($line) }
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\s*-\s+id:\s*[''"]?chatgpt-commander-bridge[''"]?\s*$') {
      $start = $i
      for ($j = $i - 1; $j -ge 0 -and $j -ge ($i - 8); $j--) {
        if ($lines[$j] -match '^- insert:\s*$') { $start = $j; break }
        if ($lines[$j] -match '^\S') { break }
      }
      $end = $i + 1
      while ($end -lt $lines.Count -and $lines[$end] -match '^\s') { $end++ }
      $lines.RemoveRange($start, $end - $start)
      $i = $start - 1
    }
  }
  return ($lines -join "`n")
}

function Test-OnlyHeaderOrBlank {
  param([string]$Text)
  $withoutComments = [regex]::Replace($Text, '(?m)^#.*$', '')
  return ($withoutComments.Trim() -eq '')
}

$DshHome = [Environment]::ExpandEnvironmentVariables($DshHome)
$DshHome = [System.IO.Path]::GetFullPath($DshHome)
if (-not (Test-Path -LiteralPath $DshHome)) {
  Write-Host "DSH 目录不存在，无需卸载: $DshHome"
  exit 0
}

$bridgeDir = Join-Path $DshHome 'chatgpt-commander-bridge'
$configPath = Join-Path $bridgeDir 'config.json'
$pluginDir = Join-Path $DshHome 'profiles\node_modules\chatgpt-commander-bridge'
$connectorDir = Join-Path $DshHome 'connectors\chatgpt'
$cordisPath = Join-Path $DshHome 'cordis.patch.yml'
$backupRoot = Join-Path $DshHome '.chatgpt-bridge-backup'
$manifestPath = Join-Path $backupRoot 'latest.json'

$manifest = $null
if (Test-Path -LiteralPath $manifestPath) {
  try {
    $manifest = Read-Utf8 $manifestPath | ConvertFrom-Json
    if ($manifest.dshHome -and ([System.IO.Path]::GetFullPath($manifest.dshHome) -ne $DshHome)) {
      Write-Warning "安装清单记录的目录 ($($manifest.dshHome)) 与本次 $DshHome 不一致；仍按清单恢复/清理。"
    }
  } catch {
    if (-not $Force) {
      throw "安装清单 $manifestPath 无法读取: $($_.Exception.Message)。如确认要强制清理请加 -Force。"
    }
    Write-Warning "安装清单无法读取，按 -Force 清理已知文件。"
    $manifest = $null
  }
}
if ($null -eq $manifest -and -not $Force) {
  throw "未找到安装清单 $manifestPath（可能未安装或已卸载）。如确认要强制清理已知文件请加 -Force。"
}

# --- Safety backup of current state ----------------------------------------
New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$runBackup = Join-Path $backupRoot ("uninstall-" + $stamp)
$suffix = 1
while (Test-Path -LiteralPath $runBackup) {
  $runBackup = Join-Path $backupRoot ("uninstall-" + $stamp + "-" + $suffix)
  $suffix += 1
}
New-Item -ItemType Directory -Path $runBackup -Force | Out-Null
$null = Backup-IfExists -Source $cordisPath -BackupDir $runBackup -Name 'cordis.patch.yml'
$null = Backup-IfExists -Source $configPath -BackupDir $runBackup -Name 'config.previous.json'
$null = Backup-IfExists -Source $pluginDir -BackupDir $runBackup -Name 'plugin-previous'
$null = Backup-IfExists -Source $connectorDir -BackupDir $runBackup -Name 'connector-previous'

# --- Optional connector unregister + files ---------------------------------
$connectorInstalled = $true
if ($null -ne $manifest -and $null -ne $manifest.connector -and $manifest.connector.PSObject.Properties.Name -contains 'installed') {
  $connectorInstalled = [bool]$manifest.connector.installed
}
if (-not $SkipConnector) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  $aaJson = if ($env:AA_LOCAL_ADMIN_JSON) { $env:AA_LOCAL_ADMIN_JSON } else { Join-Path $env:USERPROFILE '.agents-anywhere\connector-v3\local-admin.json' }
  $registerScript = Join-Path $connectorDir 'register.mjs'
  $unregistered = $false
  if ($UnregisterConnector) {
    if ($nodeCmd -and (Test-Path -LiteralPath $registerScript) -and (Test-Path -LiteralPath $aaJson)) {
      $env:DSH_HOME = $DshHome
      try {
        Push-Location $connectorDir
        & $nodeCmd.Source $registerScript remove
        $removeExit = $LASTEXITCODE
      } finally {
        Pop-Location
      }
      if ($removeExit -eq 0) {
        $unregistered = $true
        Write-Host "已从 Agents Anywhere Connector 移除自定义 agent 'chatgpt-web'。"
      } else {
        Write-Warning "Connector 注销未成功（退出码 $removeExit）；可稍后在 Agents Anywhere Desktop 中手动移除。"
      }
    } else {
      Write-Warning "未检测到 Node.js / Connector 管理文件 / 适配器脚本，跳过自动注销。可在 Agents Anywhere Desktop 中手动移除 'ChatGPT Web'。"
    }
  } elseif ($connectorInstalled -and (Test-Path -LiteralPath $registerScript) -and (Test-Path -LiteralPath $aaJson)) {
    Write-Host "提示: 未自动改动 Agents Anywhere Connector 的注册配置。如需移除自定义 agent，请运行:"
    Write-Host "      node `"$registerScript`" remove"
  }

  if ($RestoreBackup) {
    $backup = $null
    if ($null -ne $manifest -and $null -ne $manifest.connector -and $manifest.connector.backup) {
      $backup = [string]$manifest.connector.backup
    }
    if ($backup -and (Test-Path -LiteralPath $backup)) {
      if (Test-Path -LiteralPath $connectorDir) { Remove-Item -LiteralPath $connectorDir -Recurse -Force }
      Copy-Item -LiteralPath $backup -Destination $connectorDir -Recurse -Force
      Write-Host "已从备份恢复连接器目录: $connectorDir"
    } elseif ($connectorInstalled -and (Test-Path -LiteralPath $connectorDir)) {
      Remove-Item -LiteralPath $connectorDir -Recurse -Force
      Write-Host "已移除连接器目录: $connectorDir"
    }
  } elseif ($connectorInstalled -and (Test-Path -LiteralPath $connectorDir)) {
    Remove-Item -LiteralPath $connectorDir -Recurse -Force
    Write-Host "已移除连接器目录: $connectorDir"
  }
}

# --- DSH plugin -------------------------------------------------------------
if ($RestoreBackup) {
  $pluginBackup = $null
  if ($null -ne $manifest -and $null -ne $manifest.plugin -and $manifest.plugin.backup) {
    $pluginBackup = [string]$manifest.plugin.backup
  }
  if ($pluginBackup -and (Test-Path -LiteralPath $pluginBackup)) {
    if (Test-Path -LiteralPath $pluginDir) { Remove-Item -LiteralPath $pluginDir -Recurse -Force }
    Copy-Item -LiteralPath $pluginBackup -Destination $pluginDir -Recurse -Force
    Write-Host "已从备份恢复 DSH 插件目录: $pluginDir"
  } elseif (Test-Path -LiteralPath $pluginDir) {
    Remove-Item -LiteralPath $pluginDir -Recurse -Force
    Write-Host "已移除 DSH 插件目录: $pluginDir"
  }
} elseif (Test-Path -LiteralPath $pluginDir) {
  Remove-Item -LiteralPath $pluginDir -Recurse -Force
  Write-Host "已移除 DSH 插件目录: $pluginDir"
}

# --- Global cordis registration --------------------------------------------
$cordisInfo = $null
if ($null -ne $manifest -and $null -ne $manifest.cordis) { $cordisInfo = $manifest.cordis }
$removedCordis = $false
if ($RestoreBackup -and $null -ne $cordisInfo) {
  if ($cordisInfo.existed) {
    $backup = [string]$cordisInfo.backup
    if ($backup -and (Test-Path -LiteralPath $backup)) {
      Copy-Item -LiteralPath $backup -Destination $cordisPath -Force
      Write-Host "已从备份恢复 cordis.patch.yml。"
      $removedCordis = $true
    } else {
      Write-Warning "缺少 cordis.patch.yml 的安装前备份: $backup"
    }
  } elseif (Test-Path -LiteralPath $cordisPath) {
    Remove-Item -LiteralPath $cordisPath -Force
    Write-Host "已移除安装器创建的 cordis.patch.yml。"
    $removedCordis = $true
  }
} elseif ($null -ne $cordisInfo) {
  if ($cordisInfo.blockAdded -and $cordisInfo.block) {
    if (Test-Path -LiteralPath $cordisPath) {
      $text = Read-Utf8 $cordisPath
      $block = [string]$cordisInfo.block
      $updated = $null
      if ($text.Contains($block)) {
        $index = $text.IndexOf($block)
        $updated = $text.Remove($index, $block.Length)
      } else {
        $updated = Remove-BridgeEntryFallback $text
      }
      if ($cordisInfo.createdFile -and (Test-OnlyHeaderOrBlank $updated)) {
        Remove-Item -LiteralPath $cordisPath -Force
        Write-Host "已移除安装器创建的 cordis.patch.yml。"
        $removedCordis = $true
      } elseif ($updated -ne $text) {
        Write-Utf8NoBom -Path $cordisPath -Text $updated
        Write-Host "已从 cordis.patch.yml 移除 chatgpt-commander-bridge 全局注册。"
        $removedCordis = $true
      }
    }
  } else {
    Write-Host "cordis.patch.yml 的桥接条目不是本安装器添加的，保持不动。"
  }
} elseif (Test-Path -LiteralPath $cordisPath) {
  # Manifest missing (-Force): fall back to removing our known block.
  $text = Read-Utf8 $cordisPath
  $updated = Remove-BridgeEntryFallback $text
  if ($updated -ne $text) {
    Write-Utf8NoBom -Path $cordisPath -Text $updated
    Write-Host "已从 cordis.patch.yml 强制移除 chatgpt-commander-bridge 全局注册。"
    $removedCordis = $true
  }
}
if (-not $removedCordis -and -not (Test-Path -LiteralPath $cordisPath)) {
  # nothing to do
}

# --- Bridge directory -------------------------------------------------------
if ($KeepConfig) {
  if (Test-Path -LiteralPath $bridgeDir) {
    foreach ($item in @('extension', 'relay.py', 'start-relay.cmd', 'README.md', 'LICENSE', '__pycache__', 'mock_test.py', 'reader_fixture_test.js')) {
      $target = Join-Path $bridgeDir $item
      if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
    }
    Get-ChildItem -LiteralPath $bridgeDir -Filter '.relay-test-*.log' -File -ErrorAction SilentlyContinue | Remove-Item -Force
    Write-Host "已移除 relay/扩展文件，保留配置: $configPath"
  }
} elseif (Test-Path -LiteralPath $bridgeDir) {
  Remove-Item -LiteralPath $bridgeDir -Recurse -Force
  Write-Host "已移除 relay/扩展目录: $bridgeDir"
}

# --- Remove manifest (backups stay for manual rollback) --------------------
if (Test-Path -LiteralPath $manifestPath) {
  Remove-Item -LiteralPath $manifestPath -Force
}

Write-Host ""
Write-Host "================ 卸载完成 ================" -ForegroundColor Green
Write-Host "已保留备份目录: $backupRoot"
if ($null -ne $manifest -and $manifest.backupDir) {
  Write-Host "安装前原始备份: $($manifest.backupDir)"
}
Write-Host "本次卸载前备份: $runBackup"
Write-Host "如需恢复被恢复/回滚的配置，可在备份中找回对应文件；Edge 中的扩展请在 edge://extensions 手动移除。"
Write-Host "如之前注册过 Agents Anywhere Connector 自定义 agent，且未带 -UnregisterConnector，请在 Connector 界面中手动移除 'ChatGPT Web'。"
exit 0
