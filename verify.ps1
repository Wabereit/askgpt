#requires -Version 5.1
<#
  AskGPT self-check.
  Runs install/reinstall/uninstall/rollback against temporary fake DSH homes,
  then runs the Python, Node and connector protocol tests. It never touches
  the real %USERPROFILE%\.dsh.
#>
[CmdletBinding()]
param(
  [switch]$KeepTemp,
  [switch]$SkipNodeTests
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$script:passCount = 0
$script:failCount = 0
$script:skipCount = 0

function Pass([string]$name) {
  $script:passCount++
  Write-Host ("[PASS] " + $name)
}
function Fail([string]$name) {
  $script:failCount++
  Write-Host ("[FAIL] " + $name)
}
function Skip([string]$name) {
  $script:skipCount++
  Write-Host ("[SKIP] " + $name)
}
function Check([bool]$condition, [string]$name) {
  if ($condition) { Pass $name } else { Fail $name }
}
function Run-External([string]$file, [string[]]$arguments, [string]$workDir) {
  $old = Get-Location
  try {
    Set-Location -LiteralPath $workDir
    $output = & $file @arguments 2>&1 | Out-String
    $code = $LASTEXITCODE
  } finally {
    Set-Location $old
  }
  return @{ Code = $code; Output = $output }
}
function Invoke-Install([string]$homePath, [string[]]$extraArguments) {
  $all = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $root 'install.ps1'), '-DshHome', $homePath) + $extraArguments
  $r = Run-External 'powershell.exe' $all $root
  if ($r.Code -ne 0) {
    Write-Host $r.Output
  }
  return $r
}
function Invoke-Uninstall([string]$homePath, [string[]]$extraArguments) {
  $all = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $root 'uninstall.ps1'), '-DshHome', $homePath) + $extraArguments
  $r = Run-External 'powershell.exe' $all $root
  if ($r.Code -ne 0) {
    Write-Host $r.Output
  }
  return $r
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$base = Join-Path ([System.IO.Path]::GetTempPath()) ('chatgpt-bridge-verify-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$seedCordis = "# user patch`n- insert:`n    - id: other-plugin`n      name: 'other/index.js'`n"
$testConversation = 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555'
$testConversationId = '11111111-2222-4333-8444-555555555555'

try {
  New-Item -ItemType Directory -Path $base -Force | Out-Null

  # ------------------------------------------------------------------
  # 1) Fresh install over an existing, unrelated cordis.patch.yml
  # ------------------------------------------------------------------
  $home1 = Join-Path $base 'home1'
  New-Item -ItemType Directory -Path $home1 -Force | Out-Null
  $cordis1 = Join-Path $home1 'cordis.patch.yml'
  [System.IO.File]::WriteAllText($cordis1, $seedCordis, $utf8NoBom)

  $r = Invoke-Install $home1 @('-SkipConnector', '-NonInteractive', '-ConversationId', $testConversation)
  Check ($r.Code -eq 0) 'install exits 0'

  $bridgeDir = Join-Path $home1 'chatgpt-commander-bridge'
  $pluginDir = Join-Path $home1 'profiles\node_modules\chatgpt-commander-bridge'
  $configPath = Join-Path $bridgeDir 'config.json'
  Check (Test-Path -LiteralPath (Join-Path $bridgeDir 'relay.py')) 'relay.py installed'
  Check (Test-Path -LiteralPath (Join-Path $bridgeDir 'start-relay.cmd')) 'start-relay.cmd installed'
  Check (Test-Path -LiteralPath (Join-Path $bridgeDir 'README.md')) 'README.md installed'
  Check (Test-Path -LiteralPath (Join-Path $bridgeDir 'extension\manifest.json')) 'extension installed'
  Check (Test-Path -LiteralPath (Join-Path $pluginDir 'index.js')) 'plugin installed'
  Check (-not (Test-Path -LiteralPath (Join-Path $pluginDir 'devtools'))) 'plugin devtools not installed'
  Check (-not (Test-Path -LiteralPath (Join-Path $pluginDir 'test'))) 'plugin test folder not installed'

  $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
  Check ($config.conversationId -eq $testConversationId) 'config conversationId extracted from URL'
  Check ([int]$config.port -eq 8765) 'config port is 8765'
  Check ($config.relayUrl -eq 'http://127.0.0.1:8765') 'config relayUrl is local default'

  $cordisText = [System.IO.File]::ReadAllText($cordis1)
  Check ($cordisText.Contains("- id: other-plugin")) 'cordis keeps unrelated entry'
  Check (([regex]::Matches($cordisText, 'id: chatgpt-commander-bridge')).Count -eq 1) 'cordis has one bridge entry'
  Check ($cordisText.StartsWith($seedCordis)) 'cordis original content is an unchanged prefix'

  $latest = Join-Path $home1 '.chatgpt-bridge-backup\latest.json'
  Check (Test-Path -LiteralPath $latest) 'install manifest exists'
  $manifest = Get-Content -LiteralPath $latest -Raw | ConvertFrom-Json
  $backupCordis = $manifest.cordis.backup
  Check ([bool]$backupCordis -and (Test-Path -LiteralPath $backupCordis)) 'cordis backup created'
  if ($backupCordis -and (Test-Path -LiteralPath $backupCordis)) {
    Check ([System.IO.File]::ReadAllText($backupCordis) -eq $seedCordis) 'cordis backup matches original'
  }

  # ------------------------------------------------------------------
  # 2) Idempotent reinstall (no -ConversationId: keep existing config)
  # ------------------------------------------------------------------
  $r = Invoke-Install $home1 @('-SkipConnector', '-NonInteractive')
  Check ($r.Code -eq 0) 'reinstall exits 0'
  $cordisText = [System.IO.File]::ReadAllText($cordis1)
  Check (([regex]::Matches($cordisText, 'id: chatgpt-commander-bridge')).Count -eq 1) 'reinstall keeps one bridge entry'
  Check ($cordisText.StartsWith($seedCordis)) 'reinstall keeps original cordis content'
  $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
  Check ($config.conversationId -eq $testConversationId) 'reinstall preserves user conversation'
  Check (Test-Path -LiteralPath (Join-Path $pluginDir 'index.js')) 'reinstall keeps plugin'
  $manifest = Get-Content -LiteralPath $latest -Raw | ConvertFrom-Json
  Check ($manifest.cordis.backup -eq $backupCordis) 'reinstall preserves original backup record'
  Check ((Get-ChildItem -LiteralPath (Join-Path $home1 '.chatgpt-bridge-backup') -Directory).Count -ge 1) 'backup directories exist after reinstall'

  # ------------------------------------------------------------------
  # 3) Default uninstall cleans everything it installed
  # ------------------------------------------------------------------
  $r = Invoke-Uninstall $home1 @('-SkipConnector')
  Check ($r.Code -eq 0) 'uninstall exits 0'
  $cordisText = [System.IO.File]::ReadAllText($cordis1)
  Check (-not $cordisText.Contains('chatgpt-commander-bridge')) 'uninstall removes bridge entry'
  Check ($cordisText.Contains("- id: other-plugin")) 'uninstall keeps unrelated entry'
  Check ($cordisText.Trim() -eq $seedCordis.Trim()) 'uninstall restores unrelated cordis content'
  Check (-not (Test-Path -LiteralPath $pluginDir)) 'uninstall removes plugin directory'
  Check (-not (Test-Path -LiteralPath $bridgeDir)) 'uninstall removes relay/extension directory'
  Check (-not (Test-Path -LiteralPath $latest)) 'uninstall removes install manifest'
  Check (Test-Path -LiteralPath (Join-Path $home1 '.chatgpt-bridge-backup')) 'uninstall keeps backup directory'

  # ------------------------------------------------------------------
  # 4) Rollback with -RestoreBackup restores original plugin + cordis
  # ------------------------------------------------------------------
  $home2 = Join-Path $base 'home2'
  New-Item -ItemType Directory -Path $home2 -Force | Out-Null
  $cordis2 = Join-Path $home2 'cordis.patch.yml'
  [System.IO.File]::WriteAllText($cordis2, $seedCordis, $utf8NoBom)
  $oldPlugin = Join-Path $home2 'profiles\node_modules\chatgpt-commander-bridge'
  New-Item -ItemType Directory -Path $oldPlugin -Force | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $oldPlugin 'index.js'), "// original plugin`n", $utf8NoBom)

  $r = Invoke-Install $home2 @('-SkipConnector', '-NonInteractive', '-ConversationId', 'current')
  Check ($r.Code -eq 0) 'rollback-preparation install exits 0'
  Check ([System.IO.File]::ReadAllText((Join-Path $oldPlugin 'index.js')) -ne "// original plugin`n") 'plugin overwritten by install'
  $r = Invoke-Uninstall $home2 @('-SkipConnector', '-RestoreBackup')
  Check ($r.Code -eq 0) 'uninstall -RestoreBackup exits 0'
  Check ([System.IO.File]::ReadAllText($cordis2) -eq $seedCordis) 'rollback restores original cordis exactly'
  Check ([System.IO.File]::ReadAllText((Join-Path $oldPlugin 'index.js')) -eq "// original plugin`n") 'rollback restores original plugin'
  Check (-not (Test-Path -LiteralPath (Join-Path $home2 'chatgpt-commander-bridge'))) 'rollback removes relay directory'
  Check (-not (Test-Path -LiteralPath (Join-Path $home2 '.chatgpt-bridge-backup\latest.json'))) 'rollback removes manifest'

  # ------------------------------------------------------------------
  # 5) Install with no pre-existing cordis; uninstall deletes created file
  # ------------------------------------------------------------------
  $home3 = Join-Path $base 'home3'
  New-Item -ItemType Directory -Path $home3 -Force | Out-Null
  $r = Invoke-Install $home3 @('-SkipConnector', '-NonInteractive', '-ConversationId', 'current')
  Check ($r.Code -eq 0) 'install without cordis exits 0'
  Check (Test-Path -LiteralPath (Join-Path $home3 'cordis.patch.yml')) 'install creates cordis.patch.yml'
  $r = Invoke-Uninstall $home3 @('-SkipConnector')
  Check ($r.Code -eq 0) 'uninstall created-cordis case exits 0'
  Check (-not (Test-Path -LiteralPath (Join-Path $home3 'cordis.patch.yml'))) 'uninstall deletes installer-created cordis'

  # ------------------------------------------------------------------
  # 6) Relay starts with config defaults and reports health
  # ------------------------------------------------------------------
  $pythonExe = $null
  $pythonPrefix = @()
  foreach ($candidate in @('python', 'py')) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    $probe = Run-External $cmd.Source @('-c', 'import sys; raise SystemExit(0 if sys.version_info[0] >= 3 else 1)') $root
    if ($probe.Code -eq 0) {
      $pythonExe = $cmd.Source
      if ($candidate -eq 'py') { $pythonPrefix = @('-3') }
      break
    }
  }
  Check ([bool]$pythonExe) 'Python 3 detected'
  if ($pythonExe) {
    $port = Get-Random -Minimum 20000 -Maximum 45000
    $relayArgs = $pythonPrefix + @((Join-Path $root 'relay.py'), '--port', "$port", '--conversation-id', 'current')
    $proc = Start-Process -FilePath $pythonExe -ArgumentList $relayArgs -WorkingDirectory $root -PassThru -WindowStyle Hidden
    try {
      $healthy = $false
      $health = $null
      for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 250
        try {
          $health = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $port + "/health") -TimeoutSec 2
          if ($health.ok) { $healthy = $true; break }
        } catch { }
      }
      Check $healthy 'relay answers /health on a random local port'
      if ($healthy) {
        Check ($health.defaultConversationId -eq 'current') 'relay /health defaultConversationId is current'
      }
    } finally {
      if ($proc -and -not $proc.HasExited) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        try { $proc.WaitForExit(3000) | Out-Null } catch { }
      }
    }

    # start-relay.cmd launches python relay.py --help (no server is left running)
    $oldNoPause = $env:CHATGPT_NO_PAUSE
    $env:CHATGPT_NO_PAUSE = '1'
    try {
      $r = Run-External 'cmd.exe' @('/c', 'start-relay.cmd --help') $root
    } finally {
      if ($null -eq $oldNoPause) { Remove-Item Env:CHATGPT_NO_PAUSE -ErrorAction SilentlyContinue } else { $env:CHATGPT_NO_PAUSE = $oldNoPause }
    }
    Check ($r.Code -eq 0 -and $r.Output -match 'usage:') 'start-relay.cmd finds Python and launches relay'

    # Python mock relay test suite
    $r = Run-External $pythonExe ($pythonPrefix + @((Join-Path $root 'mock_test.py'))) $root
    Check ($r.Code -eq 0 -and $r.Output -match 'passed') 'mock_test.py passes'
    if ($r.Code -ne 0) { Write-Host $r.Output }
  } else {
    Skip 'Python relay and mock_test.py checks'
  }

  # ------------------------------------------------------------------
  # 7) Node tests (optional if Node is not installed)
  # ------------------------------------------------------------------
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    Skip 'Node tests (Node.js not installed)'
  } elseif ($SkipNodeTests) {
    Skip 'Node tests (-SkipNodeTests)'
  } else {
    $r = Run-External $nodeCmd.Source @((Join-Path $root 'reader_fixture_test.js')) $root
    Check ($r.Code -eq 0) 'reader_fixture_test.js passes'
    if ($r.Code -ne 0) { Write-Host $r.Output }

    $pluginRoot = Join-Path $root 'plugin'
    $devtoolsPkg = Join-Path $pluginRoot 'devtools\testdeps\node_modules\@deepseek-ai\dsh-tools\lib\index.js'
    $toolsPath = $env:DSH_TOOLS_PATH
    if (-not $toolsPath) {
      foreach ($candidate in @(
        (Join-Path $env:USERPROFILE '.dsh\profiles\desktop\node_modules\@deepseek-ai\dsh-tools\lib\index.js'),
        (Join-Path $env:USERPROFILE '.dsh\profiles\node_modules\@deepseek-ai\dsh-tools\lib\index.js')
      )) {
        if (Test-Path -LiteralPath $candidate) { $toolsPath = $candidate; break }
      }
    }
    if (Test-Path -LiteralPath $devtoolsPkg) { $toolsPath = $devtoolsPkg }
    if ($toolsPath) {
      $oldToolsPath = $env:DSH_TOOLS_PATH
      $env:DSH_TOOLS_PATH = $toolsPath
      try {
        $r = Run-External $nodeCmd.Source @('--test', 'test/plugin.test.mjs') $pluginRoot
      } finally {
        if ($null -eq $oldToolsPath) { Remove-Item Env:DSH_TOOLS_PATH -ErrorAction SilentlyContinue } else { $env:DSH_TOOLS_PATH = $oldToolsPath }
      }
      Check ($r.Code -eq 0) 'plugin.test.mjs passes'
      if ($r.Code -ne 0) { Write-Host $r.Output }
    } else {
      Skip 'plugin.test.mjs (needs devtools or DSH host @deepseek-ai/dsh-tools; set DSH_TOOLS_PATH)'
    }

    $r = Run-External $nodeCmd.Source @((Join-Path $root 'connector\smoke-test.mjs')) $root
    Check ($r.Code -eq 0) 'connector mock protocol smoke test passes'
    if ($r.Code -ne 0) { Write-Host $r.Output }
  }
} finally {
  if ($KeepTemp) {
    Write-Host ("Temp directory kept: " + $base)
  } else {
    if (Test-Path -LiteralPath $base) {
      Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

Write-Host ""
Write-Host ("Self-check summary: PASS=" + $script:passCount + " FAIL=" + $script:failCount + " SKIP=" + $script:skipCount)
if ($script:failCount -gt 0) { exit 1 } else { exit 0 }
