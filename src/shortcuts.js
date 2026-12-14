import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * Add (or inspect) the debugging-port argument on the desktop and Start Menu
 * shortcuts that launch the app. A `.dsh-backup` copy is kept beside each edit.
 */
export function syncShortcutPort(options, input = {}) {
  if (!(options.debugPort > 0)) {
    throw new Error('插件配置的 debugPort 为 0（实时刷新已关闭），无法把调试端口写进快捷方式；请先配置一个端口。')
  }
  const apply = input.apply === true
  const port = options.debugPort
  const outputFile = path.join(os.tmpdir(), `dsh-todo-shortcuts-${Date.now()}-${Math.floor(Math.random() * 1000)}.json`)
  const script = `
$ErrorActionPreference = 'Continue'
$appPath = ${psQuote(options.appPath)}
$port = ${port}
$apply = ${apply ? '$true' : '$false'}
$out = ${psQuote(outputFile)}
$roots = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar')
)
$shell = New-Object -ComObject WScript.Shell
$results = @()
foreach ($root in $roots) {
  if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
  $files = Get-ChildItem -LiteralPath $root -Filter *.lnk -Recurse -ErrorAction SilentlyContinue
  foreach ($file in $files) {
    try {
      $shortcut = $shell.CreateShortcut($file.FullName)
      $target = $shortcut.TargetPath
      if (-not $target) { continue }
      if (-not [string]::Equals($target, $appPath, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
      $current = [string]$shortcut.Arguments
      $already = $current -match '--remote-debugging-port'
      $changed = $false
      if ($apply -and -not $already) {
        $backup = $file.FullName + '.dsh-backup'
        if (-not (Test-Path -LiteralPath $backup)) { Copy-Item -LiteralPath $file.FullName -Destination $backup -Force }
        if ([string]::IsNullOrWhiteSpace($current)) {
          $next = "--remote-debugging-port=$port"
        } else {
          $next = "$current --remote-debugging-port=$port"
        }
        $shortcut.Arguments = $next
        $shortcut.Save()
        $current = $next
        $changed = $true
      }
      $results += [pscustomobject]@{ path = $file.FullName; already = $already; changed = $changed; arguments = $current }
    } catch {
      $results += [pscustomobject]@{ path = $file.FullName; error = $_.Exception.Message }
    }
  }
}
@{ applied = $apply; port = $port; shortcuts = $results } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $out -Encoding UTF8
`
  const baseArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']
  const runPowerShell = (source) => spawnSync(
    'powershell.exe',
    [...baseArgs, '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    { windowsHide: true, encoding: 'utf8', timeout: 60000 },
  )
  const readResult = () => {
    try {
      const raw = fs.readFileSync(outputFile, 'utf8').replace(/^\uFEFF/, '')
      return JSON.parse(raw)
    } catch {
      return null
    }
  }
  const entriesOf = (result) => (Array.isArray(result.shortcuts)
    ? result.shortcuts
    : result.shortcuts
      ? [result.shortcuts]
      : [])

  let run = runPowerShell(script)
  let parsed = readResult()
  let elevationDenied = false
  if (!parsed) {
    const detail = (run.stderr || run.stdout || '').trim().slice(0, 400)
    throw new Error(`读取快捷方式失败${detail ? `：${detail}` : ''}`)
  }
  if (apply && input.elevate === true && entriesOf(parsed).some((entry) => entry.error)) {
    // System-folder shortcuts need an administrator; the elevated script writes the same result file.
    try {
      fs.unlinkSync(outputFile)
    } catch {
      // It may already be gone.
    }
    const inner = Buffer.from(script, 'utf16le').toString('base64')
    const wrapper = `$ErrorActionPreference = 'Stop'
try {
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',${psQuote(inner)})
} catch {
  exit 2
}`
    run = runPowerShell(wrapper)
    const elevated = readResult()
    if (elevated) parsed = elevated
    else elevationDenied = true
  }
  try {
    fs.unlinkSync(outputFile)
  } catch {
    // Best-effort cleanup.
  }
  const shortcuts = entriesOf(parsed)
  const warnings = []
  if (shortcuts.length === 0) warnings.push('没有找到指向 Todo清单 的桌面或开始菜单快捷方式。')
  for (const entry of shortcuts) {
    if (entry.error) warnings.push(`${entry.path}：${entry.error}`)
  }
  if (elevationDenied) warnings.push('未获得管理员权限，系统目录（公共桌面 / 所有用户开始菜单）里的快捷方式没有修改。')
  return {
    applied: apply,
    port,
    count: shortcuts.length,
    items: shortcuts.map((entry) => {
      if (entry.error) return `${entry.path} · 失败：${entry.error}`
      if (entry.changed) return `${entry.path} · 已加上 --remote-debugging-port=${port}（原文件留有 .dsh-backup 备份）`
      if (entry.already) return `${entry.path} · 已带调试端口参数`
      return `${entry.path} · 未修改（试运行）`
    }),
    warnings,
  }
}
