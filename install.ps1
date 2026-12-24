#Requires -Version 5.1
<#
.SYNOPSIS
  AskGPT - Windows installer (DSH Desktop + Edge).

.DESCRIPTION
  Copies the local relay, the Edge MV3 extension, the DSH global plugin and
  (optionally) the Agents Anywhere Connector adapter into %USERPROFILE%\.dsh.
  Every change to an existing file is backed up first. No ChatGPT account,
  cookie, token or conversation content is read, written or requested.

.PARAMETER DshHome
  DSH data directory. Default: %USERPROFILE%\.dsh. Use a temp path for tests.

.PARAMETER ConversationId
  Your own ChatGPT conversation link or id (https://chatgpt.com/c/<id>), or
  "current"/empty to follow whichever ChatGPT tab is polling. When omitted,
  the installer prompts (or keeps an existing config).

.PARAMETER SkipConnector
  Do not copy the optional Agents Anywhere Connector adapter.

.PARAMETER RegisterConnector
  After copying the connector adapter, try to register the custom agent
  "chatgpt-web" (requires Node.js and Agents Anywhere Connector). Off by
  default so the live Connector configuration is never changed implicitly.

.PARAMETER NonInteractive
  Never prompt. Missing conversation input becomes "current".

.PARAMETER Force
  Allow reinstalling over a directory that has no installer manifest.
#>
[CmdletBinding()]
param(
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [string]$ConversationId,
  [switch]$SkipConnector,
  [switch]$RegisterConnector,
  [switch]$NonInteractive,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$Version = '1.3.8'
$PackageRoot = $PSScriptRoot

function Write-Utf8NoBom {
  param([string]$Path, [string]$Text)
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $encoding)
}

function Read-Utf8 {
  param([string]$Path)
  return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

function Normalize-Conversation {
  param([string]$Value)
  if ($null -eq $Value) { return 'current' }
  $v = $Value.Trim()
  if ($v -eq '' -or $v.ToLowerInvariant() -eq 'current') { return 'current' }
  if ($v -match 'https?://(?:www\.)?chatgpt\.com/c/([^/?#]+)') {
    $v = $Matches[1]
  } elseif ($v -match '^/c/([^/?#]+)') {
    $v = $Matches[1]
  }
  if ($v.Length -gt 200 -or $v -notmatch '^[^\x00-\x21\x7f]+$') {
    throw "对话链接或 ID 无效。请输入 https://chatgpt.com/c/<id> 或直接留空（current）。"
  }
  return $v
}

function Copy-IntoDirectory {
  param([string]$SourceDirectory, [string]$DestinationDirectory)
  if (Test-Path -LiteralPath $DestinationDirectory) {
    $existing = Get-Item -LiteralPath $DestinationDirectory -Force
    if (($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "目标目录 $DestinationDirectory 是符号链接/目录联接，为避免误删链接目标已停止。请手动移除该链接后重试。"
    }
    Remove-Item -LiteralPath $DestinationDirectory -Recurse -Force
  }
  New-Item -ItemType Directory -Path $DestinationDirectory -Force | Out-Null
  Copy-Item -Path (Join-Path $SourceDirectory '*') -Destination $DestinationDirectory -Recurse -Force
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

$cordisBlock = @"
- insert:
    - id: chatgpt-commander-bridge
      name: './profiles/node_modules/chatgpt-commander-bridge/index.js'
      config:
        relayUrl: 'http://127.0.0.1:8765'
"@
$cordisBlock = $cordisBlock.Replace("`r`n", "`n")
$cordisHeader = @"
# Machine-global DSH plugins, composed after each profile's own patch layer.
# Added by the chatgpt-commander-bridge installer (version $Version).
"@
$cordisHeader = $cordisHeader.Replace("`r`n", "`n") + "`n"

# --- Validate package -------------------------------------------------------
$required = @(
  'relay.py',
  'extension\manifest.json',
  'extension\background.js',
  'extension\content.js',
  'plugin\index.js',
  'plugin\lib\bridge.js',
  'plugin\lib\tools.js',
  'plugin\package.json',
  'plugin\dsh-manifest.json',
  'start-relay.cmd'
)
foreach ($rel in $required) {
  if (-not (Test-Path -LiteralPath (Join-Path $PackageRoot $rel))) {
    throw "安装包不完整，缺少文件: $rel。请重新解压完整的 zip 后再运行。"
  }
}
$manifestJson = Read-Utf8 (Join-Path $PackageRoot 'extension\manifest.json') | ConvertFrom-Json
if ($manifestJson.version -ne $Version) {
  throw "扩展版本 ($($manifestJson.version)) 与安装器版本 ($Version) 不一致，请使用完整的发布包。"
}

# --- Resolve DSH home -------------------------------------------------------
$DshHome = [Environment]::ExpandEnvironmentVariables($DshHome)
$DshHome = [System.IO.Path]::GetFullPath($DshHome)
New-Item -ItemType Directory -Path $DshHome -Force | Out-Null

$bridgeDir = Join-Path $DshHome 'chatgpt-commander-bridge'
$configPath = Join-Path $bridgeDir 'config.json'
$pluginDir = Join-Path $DshHome 'profiles\node_modules\chatgpt-commander-bridge'
$connectorDir = Join-Path $DshHome 'connectors\chatgpt'
$cordisPath = Join-Path $DshHome 'cordis.patch.yml'
$backupRoot = Join-Path $DshHome '.chatgpt-bridge-backup'
$manifestPath = Join-Path $backupRoot 'latest.json'

New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$runBackup = Join-Path $backupRoot ("run-" + $stamp)
$suffix = 1
while (Test-Path -LiteralPath $runBackup) {
  $runBackup = Join-Path $backupRoot ("run-" + $stamp + "-" + $suffix)
  $suffix += 1
}
New-Item -ItemType Directory -Path $runBackup -Force | Out-Null

# --- Load an existing install manifest (for idempotent reinstall) -----------
$manifest = $null
$isReinstall = $false
if (Test-Path -LiteralPath $manifestPath) {
  try {
    $previous = Read-Utf8 $manifestPath | ConvertFrom-Json
    if ($previous.dshHome -and ([System.IO.Path]::GetFullPath($previous.dshHome) -eq $DshHome)) {
      $manifest = $previous
      $isReinstall = $true
    }
  } catch {
    Write-Warning "旧的安装清单无法读取，将按全新安装处理: $($_.Exception.Message)"
  }
}
if ($null -eq $manifest -and -not $Force -and (Test-Path -LiteralPath $bridgeDir)) {
  # Not fatal: a manually copied old version is backed up like any other file.
  Write-Warning "检测到已有 $bridgeDir，但找不到本安装器的清单；原文件会先备份到 $runBackup。"
}

# --- Back up everything we may touch ---------------------------------------
$null = Backup-IfExists -Source $cordisPath -BackupDir $runBackup -Name 'cordis.patch.yml'
$null = Backup-IfExists -Source $configPath -BackupDir $runBackup -Name 'config.previous.json'
$null = Backup-IfExists -Source $pluginDir -BackupDir $runBackup -Name 'plugin-previous'
$null = Backup-IfExists -Source $connectorDir -BackupDir $runBackup -Name 'connector-previous'
$null = Backup-IfExists -Source $bridgeDir -BackupDir $runBackup -Name 'bridge-previous'

# --- Conversation input -----------------------------------------------------
$config = $null
if (Test-Path -LiteralPath $configPath) {
  try {
    $config = Read-Utf8 $configPath | ConvertFrom-Json
  } catch {
    throw "已有配置文件 $configPath 不是有效的 JSON。请先备份并删除/修正它，再重新运行安装。"
  }
}

$conversation = $null
if ($PSBoundParameters.ContainsKey('ConversationId')) {
  $conversation = Normalize-Conversation $ConversationId
} elseif ($null -ne $config -and $config.conversationId) {
  $conversation = Normalize-Conversation ([string]$config.conversationId)
} elseif ($NonInteractive) {
  $conversation = 'current'
} else {
  Write-Host ""
  Write-Host "请填写你要使用的 ChatGPT 对话链接或 ID。" -ForegroundColor Cyan
  Write-Host "  例: https://chatgpt.com/c/xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
  Write-Host "  直接回车 = current（由当前正在轮询的 ChatGPT 标签页处理，最省事）。"
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    $answer = Read-Host "对话链接/ID [current]"
    try {
      $conversation = Normalize-Conversation ([string]$answer)
      break
    } catch {
      Write-Warning $_.Exception.Message
    }
  }
  if ($null -eq $conversation) { throw "没有收到有效的对话链接/ID。" }
}

$port = 8765
if ($null -ne $config -and $null -ne $config.port) {
  $parsedPort = 0
  if ([int]::TryParse([string]$config.port, [ref]$parsedPort) -and $parsedPort -ge 1 -and $parsedPort -le 65535) {
    $port = $parsedPort
  }
}

# --- Copy relay + extension -------------------------------------------------
New-Item -ItemType Directory -Path $bridgeDir -Force | Out-Null
$tolistDir = Join-Path $DshHome 'skills\tolist'
New-Item -ItemType Directory -Path $tolistDir -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PackageRoot 'tolist\SKILL.md') -Destination $tolistDir -Force
$toshowDir = Join-Path $DshHome 'skills\toshow'
New-Item -ItemType Directory -Path $toshowDir -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PackageRoot 'toshow\SKILL.md') -Destination $toshowDir -Force
Copy-Item -LiteralPath (Join-Path $PackageRoot 'todsh.mjs') -Destination (Join-Path $bridgeDir 'todsh.mjs') -Force
Copy-Item -LiteralPath (Join-Path $PackageRoot 'relay.py') -Destination (Join-Path $bridgeDir 'relay.py') -Force
Copy-Item -LiteralPath (Join-Path $PackageRoot 'start-relay.cmd') -Destination (Join-Path $bridgeDir 'start-relay.cmd') -Force
if (Test-Path -LiteralPath (Join-Path $PackageRoot 'README.md')) {
  Copy-Item -LiteralPath (Join-Path $PackageRoot 'README.md') -Destination (Join-Path $bridgeDir 'README.md') -Force
}
if (Test-Path -LiteralPath (Join-Path $PackageRoot 'LICENSE')) {
  Copy-Item -LiteralPath (Join-Path $PackageRoot 'LICENSE') -Destination (Join-Path $bridgeDir 'LICENSE') -Force
}
Copy-IntoDirectory -SourceDirectory (Join-Path $PackageRoot 'extension') -DestinationDirectory (Join-Path $bridgeDir 'extension')
Get-ChildItem -LiteralPath (Join-Path $bridgeDir 'extension') -Filter '*.map' -File -ErrorAction SilentlyContinue | Remove-Item -Force

$relayUrl = "http://127.0.0.1:$port"
$cordisBlock = $cordisBlock.Replace("relayUrl: 'http://127.0.0.1:8765'", "relayUrl: '$relayUrl'")
$configObj = [ordered]@{
  conversationId = $conversation
  port = $port
  relayUrl = $relayUrl
}
Write-Utf8NoBom -Path $configPath -Text (($configObj | ConvertTo-Json -Depth 4) + "`n")

# --- Copy DSH global plugin -------------------------------------------------
New-Item -ItemType Directory -Path (Split-Path -Parent $pluginDir) -Force | Out-Null
Copy-IntoDirectory -SourceDirectory (Join-Path $PackageRoot 'plugin') -DestinationDirectory $pluginDir
# The installed plugin only needs runtime files; test/dev dependencies stay in the package.
foreach ($extra in @('test', 'devtools')) {
  $extraPath = Join-Path $pluginDir $extra
  if (Test-Path -LiteralPath $extraPath) { Remove-Item -LiteralPath $extraPath -Recurse -Force }
}

# --- Register the plugin globally in cordis.patch.yml ----------------------
$cordisExisted = Test-Path -LiteralPath $cordisPath
$localBlockAdded = $false
$localCreatedFile = $false
$appendedText = ''

if (-not $cordisExisted) {
  $newText = $cordisHeader + "`n" + $cordisBlock
  $appendedText = $cordisBlock
  Write-Utf8NoBom -Path $cordisPath -Text $newText
  $localBlockAdded = $true
  $localCreatedFile = $true
} else {
  $origText = Read-Utf8 $cordisPath
  $entryPattern = '(?m)^\s*-\s+id:\s*[''"]?chatgpt-commander-bridge[''"]?\s*$'
  if ($origText -match $entryPattern) {
    Write-Host "cordis.patch.yml 已包含 chatgpt-commander-bridge 全局注册，保持不动。"
  } else {
    $separator = ''
    if ($origText.Length -gt 0 -and -not $origText.EndsWith("`n")) { $separator = "`n" }
    $appendedText = $separator + $cordisBlock
    Write-Utf8NoBom -Path $cordisPath -Text ($origText + $appendedText)
    $localBlockAdded = $true
    Write-Host "已在 cordis.patch.yml 末尾添加 chatgpt-commander-bridge 全局注册。"
  }
}

# --- Optional connector -----------------------------------------------------
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$aaJson = if ($env:AA_LOCAL_ADMIN_JSON) { $env:AA_LOCAL_ADMIN_JSON } else { Join-Path $env:USERPROFILE '.agents-anywhere\connector-v3\local-admin.json' }
$connectorCopied = $false
$connectorSkipReason = ''
if ($SkipConnector) {
  $connectorSkipReason = '按 -SkipConnector 跳过'
} elseif (-not $nodeCmd) {
  $connectorSkipReason = '未检测到 Node.js'
} elseif (-not (Test-Path -LiteralPath $aaJson)) {
  $connectorSkipReason = "未检测到 Agents Anywhere Connector（$aaJson）"
} else {
  Copy-IntoDirectory -SourceDirectory (Join-Path $PackageRoot 'connector') -DestinationDirectory $connectorDir
  $connectorCopied = $true
}

# --- Merge / write install manifest ----------------------------------------
if ($null -eq $manifest) {
  $manifest = [ordered]@{
    version = $Version
    installedAt = (Get-Date).ToString('o')
    dshHome = $DshHome
    packageRoot = $PackageRoot
    backupDir = $runBackup
    bridgeDir = $bridgeDir
    configPath = $configPath
    conversationId = $conversation
    cordis = [ordered]@{
      path = $cordisPath
      existed = [bool]$cordisExisted
      createdFile = [bool]$localCreatedFile
      blockAdded = [bool]$localBlockAdded
      block = $appendedText
      header = $cordisHeader
      backup = if ($cordisExisted) { Join-Path $runBackup 'cordis.patch.yml' } else { $null }
    }
    plugin = [ordered]@{
      path = $pluginDir
      existed = [bool](Test-Path -LiteralPath (Join-Path $runBackup 'plugin-previous'))
      backup = if (Test-Path -LiteralPath (Join-Path $runBackup 'plugin-previous')) { Join-Path $runBackup 'plugin-previous' } else { $null }
    }
    connector = [ordered]@{
      path = $connectorDir
      installed = [bool]$connectorCopied
      existed = [bool](Test-Path -LiteralPath (Join-Path $runBackup 'connector-previous'))
      backup = if (Test-Path -LiteralPath (Join-Path $runBackup 'connector-previous')) { Join-Path $runBackup 'connector-previous' } else { $null }
    }
    lastRunBackupDir = $runBackup
  }
} else {
  # Idempotent reinstall: keep the original pre-install rollback points, but
  # refresh the metadata and record the new safety copy of this run.
  $manifest.version = $Version
  $manifest.installedAt = (Get-Date).ToString('o')
  $manifest.packageRoot = $PackageRoot
  $manifest.conversationId = $conversation
  $manifest.lastRunBackupDir = $runBackup
  if ($connectorCopied) { $manifest.connector.installed = $true }
  if ($null -eq $manifest.connector.backup -and (Test-Path -LiteralPath (Join-Path $runBackup 'connector-previous'))) {
    $manifest.connector.backup = Join-Path $runBackup 'connector-previous'
  }
}
Write-Utf8NoBom -Path $manifestPath -Text (($manifest | ConvertTo-Json -Depth 8) + "`n")

# --- Environment detection and next steps ----------------------------------
$pythonCmd = $null
foreach ($candidate in @('py', 'python', 'python3')) {
  if (Get-Command $candidate -ErrorAction SilentlyContinue) { $pythonCmd = $candidate; break }
}

Write-Host ""
Write-Host "================ 安装完成 ($Version) ================" -ForegroundColor Green
Write-Host "DSH 目录        : $DshHome"
Write-Host "Relay 与扩展    : $bridgeDir"
Write-Host "DSH 插件        : $pluginDir"
Write-Host "配置文件        : $configPath"
Write-Host "默认对话        : $conversation"
if ($conversation -eq 'current') {
  Write-Host "                  （跟随当前打开并正在轮询的 ChatGPT 标签页）"
} else {
  Write-Host "                  （会发送到 https://chatgpt.com/c/$conversation，请确保 Edge 打开的是这个对话）"
}
Write-Host "插件全局注册    : $cordisPath"
Write-Host "安装备份        : $($manifest['backupDir'])"
Write-Host ""

if ($pythonCmd) {
  Write-Host "[OK] 已检测到 Python 启动器 '$pythonCmd'。" -ForegroundColor Green
} else {
  Write-Warning "未检测到 Python 3。启动 relay 前请安装 Python 3（https://www.python.org/downloads/，安装时勾选 Add python.exe to PATH），然后运行 start-relay.cmd。"
}

if ($connectorCopied) {
  Write-Host "[可选] 连接器适配器已复制到: $connectorDir"
  if ($RegisterConnector) {
    if (-not $nodeCmd) {
      Write-Warning "未检测到 Node.js，跳过 Connector 注册。需要时安装 Node.js 后手动运行: node `"$connectorDir\register.mjs`" add"
    } elseif (-not (Test-Path -LiteralPath $aaJson)) {
      Write-Warning "未检测到 Agents Anywhere Connector，跳过注册。安装并启动 Connector 后再手动运行: node `"$connectorDir\register.mjs`" add"
    } else {
      $env:DSH_HOME = $DshHome
      try {
        Push-Location $connectorDir
        & $nodeCmd.Source (Join-Path $connectorDir 'register.mjs') add
        $registerExit = $LASTEXITCODE
      } finally {
        Pop-Location
      }
      if ($registerExit -ne 0) {
        Write-Warning "Connector 注册未成功（退出码 $registerExit）。relay/插件仍可正常使用；可稍后手动运行: node `"$connectorDir\register.mjs`" add"
      } else {
        Write-Host "[OK] 已尝试注册 Connector 自定义 agent 'chatgpt-web'。" -ForegroundColor Green
      }
    }
  } elseif ($nodeCmd -and (Test-Path -LiteralPath $aaJson)) {
    Write-Host "[可选] 检测到 Node.js 与 Agents Anywhere Connector。如需在旧会话中使用 connector_subagent(agent:`"chatgpt-web`")，请运行:"
    Write-Host "       node `"$connectorDir\register.mjs`" add"
  } else {
    Write-Host "[可选] 未检测到 Node.js 或 Agents Anywhere Connector，已跳过注册；不影响 DSH 的 chatgpt_ask / chatgpt_bridge_status。"
  }
} else {
  Write-Host "[可选] 已跳过连接器组件：$connectorSkipReason。DSH 的 chatgpt_ask / chatgpt_bridge_status 不受影响。"
}

Write-Host ""
Write-Host "下一步:" -ForegroundColor Cyan
Write-Host "  1. 打开 Edge 的 edge://extensions，开启「开发人员模式」，点击「加载解压缩的扩展」，"
Write-Host "     选择: $bridgeDir\extension"
Write-Host "  2. 在 Edge 中登录你自己的 ChatGPT，并打开 $conversation 对应的对话页（current 时打开任意你要用的对话页）。"
Write-Host "  3. 双击运行: $bridgeDir\start-relay.cmd （保持窗口打开；需要 Python 3）。"
Write-Host "  4. 重启 DSH Desktop，在新会话中调用 chatgpt_bridge_status 检查连接，再用 chatgpt_ask 提问。"
Write-Host "  详细步骤和故障排查见安装包里的 README.md。"
Write-Host ""
exit 0
