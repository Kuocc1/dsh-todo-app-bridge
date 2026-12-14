/**
 * Host half of the Todo清单 bridge.
 *
 * Todo清单 (package name `todo-list`, https://todo.evestudio.cn) stores its
 * tasks in a plain SQLite file at `%APPDATA%\todo-list\todos.db`. This plugin
 * reads that file and inserts tasks into it with the same row shape the app
 * itself writes, so the tasks show up in the app and are pushed to the user's
 * account by the app's own sync engine.
 *
 * The app is a running desktop process we do not control: it caches tasks in
 * its renderer and only reacts to database changes it made itself. Rows written
 * here are therefore visible after the app reloads (restart), and until then a
 * running window keeps showing the old list.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

export const name = 'todo-app-bridge'
export const inject = ['tools']

const APP_FOLDER = 'todo-list'
const DATABASE_NAME = 'todos.db'
const BACKUP_SUFFIX = '.dsh-backup'
const BACKUP_INTERVAL_MS = 6 * 60 * 60 * 1000
const MAX_ITEMS = 50
const MAX_TITLE_LENGTH = 500
const DEFAULT_APP_PATH = 'D:\\Todo清单\\todo-list\\Todo清单.exe'
const DEFAULT_DEBUG_PORT = 9333
const RANDOM_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const WORKLOADS = [2, 3, 5, 9]

/** Default database path for the current Windows user. */
export function defaultDatabasePath() {
  const appData = process.env.APPDATA
  if (!appData) {
    throw new Error('APPDATA 未设置，无法定位 Todo清单 数据目录；请在插件配置中填写 databasePath')
  }
  return path.join(appData, APP_FOLDER, DATABASE_NAME)
}

/** Resolve the plugin config into the values the helpers use. */
export function resolveOptions(config) {
  const source = config && typeof config === 'object' ? config : {}
  const configured = typeof source.databasePath === 'string' ? source.databasePath.trim() : ''
  const workload = Number(source.defaultWorkload)
  const appPath = typeof source.appPath === 'string' && source.appPath.trim() ? source.appPath.trim() : DEFAULT_APP_PATH
  const port = Number(source.debugPort)
  // 0 是有效配置：关闭调试端口与实时刷新。
  const debugPort = Number.isInteger(port) && port >= 0 ? port : DEFAULT_DEBUG_PORT
  // 默认开启：应用没开时，写入前自动带调试端口启动它，写入才会即时同步。
  const autoLaunch = source.autoLaunch !== false
  return {
    databasePath: configured || defaultDatabasePath(),
    defaultCategoryId: Number.isInteger(source.defaultCategoryId) ? source.defaultCategoryId : 0,
    defaultWorkload: WORKLOADS.includes(workload) ? workload : 2,
    appPath,
    debugPort,
    autoLaunch,
  }
}

/* ------------------------------------------------------------------ dates */

function pad(value) {
  return String(value).padStart(2, '0')
}

/** Local midnight of the given date, in epoch milliseconds. */
function startOfLocalDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** Format an epoch-millisecond local-midnight timestamp as YYYY-MM-DD. */
export function formatDay(timestamp) {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Format an epoch-millisecond timestamp as YYYY-MM-DD HH:mm. */
export function formatDateTime(timestamp) {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  return `${formatDay(timestamp)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * Parse a due date into a local-midnight timestamp.
 * Accepts `YYYY-MM-DD`, `today`, `tomorrow`, `none` and empty input.
 */
export function parseDueDate(input, now = new Date()) {
  if (input === undefined || input === null) return null
  const text = String(input).trim().toLowerCase()
  if (text === '' || text === 'none' || text === 'no-date' || text === 'nodate') return null
  if (text === 'today') return startOfLocalDay(now)
  if (text === 'tomorrow') return startOfLocalDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))
  const matched = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text)
  if (!matched) {
    throw new Error(`日期格式无法识别：${input}；请使用 YYYY-MM-DD、today、tomorrow 或 none`)
  }
  const year = Number(matched[1])
  const month = Number(matched[2])
  const day = Number(matched[3])
  const date = new Date(year, month - 1, day)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new Error(`日期不存在：${input}`)
  }
  return date.getTime()
}

/**
 * Parse a reminder into an absolute timestamp.
 * Accepts `HH:mm` on the task's day, or `YYYY-MM-DD HH:mm`.
 */
export function parseReminderAt(input, dayStart, now = new Date()) {
  if (input === undefined || input === null) return null
  const text = String(input).trim()
  if (text === '') return null
  const base = dayStart === 0 ? startOfLocalDay(now) : dayStart
  const timeOnly = /^(\d{1,2}):(\d{2})$/.exec(text)
  const full = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/.exec(text)
  let date
  let hours
  let minutes
  if (timeOnly) {
    date = new Date(base)
    hours = Number(timeOnly[1])
    minutes = Number(timeOnly[2])
  } else if (full) {
    date = new Date(Number(full[1]), Number(full[2]) - 1, Number(full[3]))
    hours = Number(full[4])
    minutes = Number(full[5])
  } else {
    throw new Error(`提醒时间格式无法识别：${input}；请使用 HH:mm 或 YYYY-MM-DD HH:mm`)
  }
  if (hours > 24 || minutes > 59 || (hours === 24 && minutes !== 0)) {
    throw new Error(`提醒时间无效：${input}`)
  }
  // "24:00" means midnight at the end of the day.
  if (hours === 24) {
    date.setDate(date.getDate() + 1)
    hours = 0
  }
  date.setHours(hours, minutes, 0, 0)
  return date.getTime()
}

/* -------------------------------------------------------------- database */

/** Open the app database and confirm it is the schema this plugin understands. */
export function openDatabase(options) {
  const databasePath = options.databasePath
  if (!fs.existsSync(databasePath)) {
    throw new Error(`找不到 Todo清单 数据库：${databasePath}`)
  }
  const db = new DatabaseSync(databasePath)
  db.exec('PRAGMA busy_timeout = 5000')
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'todos'").get()
  if (!table) {
    db.close()
    throw new Error(`不是受支持的 Todo清单 数据文件（缺少 todos 表）：${databasePath}`)
  }
  return db
}

/**
 * Save a consistent snapshot of the database once every few hours before the
 * first write. VACUUM INTO reads through the -wal file, which a plain file
 * copy would leave out, so the backup matches what SQLite currently sees.
 */
function backupDatabase(db, databasePath) {
  const target = databasePath + BACKUP_SUFFIX
  try {
    const stat = fs.existsSync(target) ? fs.statSync(target) : null
    if (stat && Date.now() - stat.mtimeMs <= BACKUP_INTERVAL_MS) return
    const temp = `${target}.tmp`
    fs.rmSync(temp, { force: true })
    db.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`)
    fs.copyFileSync(temp, target)
    fs.rmSync(temp, { force: true })
  } catch {
    // A backup is best-effort; never block a write on it.
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

const closeTimers = new Map()

function clearScheduledClose(key) {
  const timer = closeTimers.get(key)
  if (timer) {
    clearTimeout(timer)
    closeTimers.delete(key)
  }
}

/**
 * Schedule the app to close later, either a number of minutes from now
 * (`closeAfterMinutes`) or at a clock time (`closeAt`).
 * Returns the close time, or null when nothing was scheduled.
 */
export function scheduleAppClose(options, input = {}) {
  const now = Date.now()
  let delayMs = null
  if (Number.isFinite(input.closeAfterMinutes) && input.closeAfterMinutes > 0) {
    delayMs = input.closeAfterMinutes * 60_000
  } else if (typeof input.closeAt === 'string' && input.closeAt.trim() !== '') {
    let target = parseReminderAt(input.closeAt, 0, new Date(now))
    if (target !== null) {
      // A clock time that already passed means the next day.
      if (target <= now) target += 24 * 60 * 60 * 1000
      delayMs = target - now
    }
  }
  if (delayMs === null) return null
  clearScheduledClose(options.appPath)
  const timer = setTimeout(() => {
    closeTimers.delete(options.appPath)
    closeApp(options).catch(() => {})
  }, delayMs)
  if (typeof timer.unref === 'function') timer.unref()
  closeTimers.set(options.appPath, timer)
  return new Date(now + delayMs)
}

/** Whether the app's Chromium debugging endpoint answers on the local port. */
export async function cdpReachable(port) {
  if (!Number.isInteger(port) || port <= 0) return false
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) })
    return response.ok
  } catch {
    return false
  }
}

/** Evaluate one expression inside the app's main window renderer. */
export async function cdpEvaluate(port, expression, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
  const targets = await response.json()
  const pages = targets.filter((target) => target.type === 'page')
  const target = pages.find((page) => /index\.html/i.test(page.url)) ?? pages[0]
  if (!target?.webSocketDebuggerUrl) throw new Error('没有找到可连接的 Todo清单 窗口')
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接调试端口超时')), 3000)
      socket.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      socket.onerror = () => {
        clearTimeout(timer)
        reject(new Error('连接调试端口失败'))
      }
    })
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('调试调用超时')), timeoutMs)
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data)
        if (message.id === 1) {
          clearTimeout(timer)
          resolve(message)
        }
      }
      socket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true },
      }))
    })
    if (reply.error) throw new Error(reply.error.message)
    if (reply.result?.exceptionDetails) {
      throw new Error(reply.result.exceptionDetails.exception?.description ?? '渲染进程执行失败')
    }
    return reply.result?.result?.value
  } finally {
    socket.close()
  }
}

/**
 * Ask a running app window to re-read tasks from the database.
 * Returns 'refreshed', 'not-running', 'debug-disabled', 'no-debug-port' or 'failed'.
 */
export async function refreshAppUi(options) {
  if (!appProcessRunning(options.appPath)) return 'not-running'
  if (!(options.debugPort > 0)) return 'debug-disabled'
  if (!(await cdpReachable(options.debugPort))) return 'no-debug-port'
  try {
    const value = await cdpEvaluate(
      options.debugPort,
      `(async () => {
        if (!window.vuexStore) return 'no-store'
        await window.vuexStore.dispatch('todo/refreshViews')
        return 'ok'
      })()`,
    )
    return value === 'ok' ? 'refreshed' : 'failed'
  } catch {
    return 'failed'
  }
}

/** Stop the app process so a debugging-enabled instance can replace it. */
async function stopApp(appPath) {
  const image = path.basename(appPath)
  const kill = (force) => new Promise((resolve) => {
    const args = force ? ['/F', '/IM', image] : ['/IM', image]
    const child = spawn('taskkill', args, { stdio: 'ignore', windowsHide: true })
    child.on('exit', () => resolve())
    child.on('error', () => resolve())
  })
  await kill(false)
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(200)
    if (!appProcessRunning(appPath)) return
  }
  await kill(true)
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await sleep(200)
    if (!appProcessRunning(appPath)) return
  }
  throw new Error('无法关闭 Todo清单，请先手动退出后再重试')
}

/**
 * Start the app with a local debugging port, so later writes can refresh its UI.
 * With `restart`, an already running instance is closed first.
 */
export async function launchApp(options, input = {}) {
  const port = Number.isInteger(input.port) && input.port > 0 ? input.port : options.debugPort
  const debugEnabled = port > 0
  if (!fs.existsSync(options.appPath)) {
    throw new Error(`找不到 Todo清单 可执行文件：${options.appPath}；请在插件配置中设置 appPath`)
  }
  const running = appProcessRunning(options.appPath)
  if (running && input.restart !== true) {
    if (debugEnabled && (await cdpReachable(port))) {
      return { started: false, running: true, debugPort: port, message: '应用已在运行，界面可直接刷新。' }
    }
    return {
      started: false,
      running: true,
      debugPort: 0,
      message: debugEnabled
        ? '应用已在运行，但没有开启调试端口；需要以 restart: true 重新打开一次，之后写入才能实时显示。'
        : '应用已在运行；插件配置的 debugPort 为 0，实时刷新已关闭，写入会在应用下次启动时可见。',
    }
  }
  if (running) await stopApp(options.appPath)
  // A harness shell may export ELECTRON_RUN_AS_NODE, which would turn the app
  // into a plain Node process that rejects Chromium flags and exits at once.
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE
  const args = debugEnabled ? [`--remote-debugging-port=${port}`] : []
  const child = spawn(options.appPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    env,
  })
  let exitInfo = null
  child.on('exit', (code, signal) => {
    exitInfo = { code, signal }
  })
  child.unref()
  await sleep(1200)
  if (exitInfo) {
    return {
      started: false,
      running: false,
      debugPort: 0,
      message: `Todo清单 启动后立即退出（exit ${exitInfo.code ?? exitInfo.signal}），可能是已有实例在运行，或它拒绝由其他进程启动。`,
    }
  }
  let reachable = false
  if (debugEnabled) {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await sleep(250)
      if (await cdpReachable(port)) {
        reachable = true
        break
      }
    }
  }
  return {
    started: true,
    running: true,
    debugPort: reachable ? port : 0,
    message: !debugEnabled
      ? '已启动 Todo清单（调试端口按配置关闭）；写入会在界面下次刷新或重启后可见。'
      : reachable
        ? `已启动 Todo清单，调试端口 ${port} 就绪；之后写入会实时显示。`
        : '已启动 Todo清单，但调试端口未就绪；写入后仍需手动刷新界面。',
  }
}

/** Whether a process with the app's image name is running. */
function appProcessRunning(appPath) {
  const image = path.basename(appPath)
  const result = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/NH'], { encoding: 'utf8', windowsHide: true })
  return /\.exe/i.test(result.stdout ?? '')
}

/** Close the app, trying a normal close first and forcing it if needed. */
export async function closeApp(options) {
  const image = path.basename(options.appPath)
  if (!appProcessRunning(options.appPath)) {
    return { closed: false, wasRunning: false, forced: false, message: 'Todo清单 没有在运行。' }
  }
  spawnSync('taskkill', ['/IM', image], { windowsHide: true })
  for (let attempt = 0; attempt < 24; attempt += 1) {
    await sleep(250)
    if (!appProcessRunning(options.appPath)) {
      return { closed: true, wasRunning: true, forced: false, message: 'Todo清单 已关闭。' }
    }
  }
  spawnSync('taskkill', ['/F', '/IM', image], { windowsHide: true })
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await sleep(250)
    if (!appProcessRunning(options.appPath)) {
      return {
        closed: true,
        wasRunning: true,
        forced: true,
        message: 'Todo清单 没有响应正常关闭，已强制结束（可能有未保存的编辑）。',
      }
    }
  }
  return {
    closed: false,
    wasRunning: true,
    forced: true,
    message: '无法关闭 Todo清单，请在任务管理器里手动结束。',
  }
}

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

function randomSuffix(length) {
  let text = ''
  for (let index = 0; index < length; index += 1) {
    text += RANDOM_CHARS[Math.floor(Math.random() * RANDOM_CHARS.length)]
  }
  return text
}

/** Normalize task text the same way the app does. */
function normalizeText(value) {
  return String(value).replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/\t/g, ' ')
}

/** Categories (清单) as the app last backed them up. */
export function readCategories(databasePath) {
  const file = path.join(path.dirname(databasePath), 'critical-state-backup.json')
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    let state = parsed?.backup?.categoryState ?? parsed?.categoryState
    // The app stores this section as a JSON string inside the backup document.
    if (typeof state === 'string') state = JSON.parse(state)
    const list = state?.list ?? []
    if (!Array.isArray(list)) return []
    return list
      .filter((entry) => entry && entry.categoryId !== undefined && !entry.delete)
      .map((entry) => ({
        id: Number(entry.categoryId),
        name: entry.categoryName ? String(entry.categoryName) : '',
        color: entry.categoryColor ? String(entry.categoryColor) : '',
      }))
  } catch {
    return []
  }
}

/** Resolve a list name or numeric id to the app's category id. */
export function resolveCategoryId(databasePath, value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'number' && Number.isInteger(value)) return value
  const text = String(value).trim()
  if (/^-?\d+$/.test(text)) return Number(text)
  const categories = readCategories(databasePath)
  const hit = categories.find(
    (entry) => entry.name === text || entry.name.toLowerCase() === text.toLowerCase(),
  )
  if (!hit) {
    const names = categories.map((entry) => entry.name).filter(Boolean)
    throw new Error(
      `未知清单「${value}」。可用清单：${names.length > 0 ? names.join('、') : '（暂无命名清单）'}`,
    )
  }
  return hit.id
}

/* ---------------------------------------------------------------- writes */

function nextTaskId(db, userId, now) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = `tid_${userId}${randomSuffix(6)}_${now}`
    const existing = db.prepare('SELECT 1 AS hit FROM todos WHERE task_id = ?').get(candidate)
    if (!existing) return candidate
  }
  throw new Error('无法生成唯一的任务 id，请重试')
}

/**
 * Insert one or more tasks into the app database.
 *
 * @param options Resolved plugin options.
 * @param input Tool arguments.
 * @returns A display and programmatic summary of the write.
 */
export function addTasks(options, input) {
  const items = Array.isArray(input?.items) ? input.items : []
  if (items.length === 0) throw new Error('items 至少需要一个任务')
  if (items.length > MAX_ITEMS) throw new Error(`单次最多写入 ${MAX_ITEMS} 个任务`)

  const nowDate = new Date()
  const now = nowDate.getTime()
  const fallbackDay = parseDueDate(input?.date === undefined ? 'today' : input.date, nowDate)
  const addToTop = input?.addToTop !== false

  const prepared = items.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`items[${index}] 不是任务对象`)
    const title = normalizeText(item.title ?? '').trim()
    if (!title) throw new Error(`items[${index}].title 不能为空`)
    if (title.length > MAX_TITLE_LENGTH) throw new Error(`items[${index}].title 超过 ${MAX_TITLE_LENGTH} 字`)
    let due = item.dueDate === undefined ? fallbackDay : parseDueDate(item.dueDate, nowDate)
    let dayStart = due === null ? 0 : startOfLocalDay(new Date(due))
    const reminderInput = item.remindAt === undefined ? input?.remindAt : item.remindAt
    const reminder = parseReminderAt(reminderInput, dayStart, nowDate)
    // A reminder without a task date puts the task on the reminder's day.
    if (reminder !== null && dayStart === 0) {
      dayStart = startOfLocalDay(new Date(reminder))
      due = dayStart
    }
    const categoryId = resolveCategoryId(
      options.databasePath,
      item.list === undefined ? input?.list : item.list,
      options.defaultCategoryId,
    )
    return {
      title,
      note: item.note === undefined || item.note === null ? '' : String(item.note),
      due,
      dayStart,
      reminder,
      categoryId,
    }
  })

  const db = openDatabase(options)
  backupDatabase(db, options.databasePath)
  const added = []
  const skipped = []
  try {
    const userId =
      db
        .prepare('SELECT user_id FROM todos WHERE user_id IS NOT NULL AND user_id <> 0 ORDER BY create_time DESC LIMIT 1')
        .get()?.user_id ?? 0
    const insert = db.prepare(`
      INSERT INTO todos (
        task_id, user_id, task_content, task_describe, complete, deleted,
        create_time, update_time, sync_time, todo_time, day_start, reminder_time,
        task_sort, snow_add, snow_assess, standby_str1, standby_str2, standby_str3,
        standby_str4, standby_int1, status, version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const duplicate = db.prepare(
      'SELECT task_id FROM todos WHERE deleted = 0 AND task_content = ? AND day_start = ? LIMIT 1',
    )
    const boundsStatement = db.prepare(
      'SELECT MIN(task_sort) AS low, MAX(task_sort) AS high FROM todos WHERE deleted = 0 AND day_start = ?',
    )
    const boundsByDay = new Map()
    const boundsFor = (dayStart) => {
      if (!boundsByDay.has(dayStart)) boundsByDay.set(dayStart, boundsStatement.get(dayStart))
      return boundsByDay.get(dayStart)
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      // Resolve duplicates first so the accepted tasks keep the requested order.
      const accepted = []
      const seen = new Set()
      for (const entry of prepared) {
        const key = `${entry.dayStart}\u0000${entry.title}`
        const isDuplicate = input?.allowDuplicates !== true
          && (seen.has(key) || duplicate.get(entry.title, entry.dayStart) !== undefined)
        if (isDuplicate) {
          skipped.push({ title: entry.title, reason: 'duplicate' })
          continue
        }
        seen.add(key)
        accepted.push(entry)
      }
      const groupSize = new Map()
      for (const entry of accepted) {
        groupSize.set(entry.dayStart, (groupSize.get(entry.dayStart) ?? 0) + 1)
      }
      const placed = new Map()
      for (const entry of accepted) {
        const index = placed.get(entry.dayStart) ?? 0
        placed.set(entry.dayStart, index + 1)
        const bounds = boundsFor(entry.dayStart)
        const total = groupSize.get(entry.dayStart) ?? 1
        const low = bounds.low === null || bounds.low === undefined ? 5000 : Number(bounds.low)
        const high = bounds.high === null || bounds.high === undefined ? 5000 : Number(bounds.high)
        const taskSort = addToTop
          ? Math.max(low - (total - index), 0.001)
          : high + index + 1
        const taskId = nextTaskId(db, userId, now)
        insert.run(
          taskId,
          userId,
          entry.title,
          entry.note,
          0,
          0,
          now,
          now,
          0,
          entry.due === null ? 0 : entry.due,
          entry.dayStart,
          entry.reminder === null ? 0 : entry.reminder,
          taskSort,
          0,
          options.defaultWorkload,
          null,
          null,
          null,
          null,
          entry.categoryId,
          'add',
          0,
        )
        added.push({
          id: taskId,
          title: entry.title,
          date: formatDay(entry.dayStart),
          reminder: entry.reminder,
          listId: entry.categoryId,
        })
      }
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failures; the original error is what matters.
      }
      throw error
    }
  } finally {
    db.close()
  }

  const warnings = []
  if (added.some((entry) => entry.reminder !== null && entry.reminder <= now)) {
    warnings.push('有任务的提醒时间已经过去，应用不会为它再发通知。')
  }
  return {
    addedCount: added.length,
    skippedCount: skipped.length,
    date: formatDay(fallbackDay ?? 0),
    items: added.map((entry) => `${entry.title}${entry.date ? `（${entry.date}${entry.reminder ? ` · 提醒 ${formatDateTime(entry.reminder)}` : ''}）` : ''} · ${entry.id}`),
    skippedTitles: skipped.map((entry) => entry.title),
    warnings,
  }
}

/* ----------------------------------------------------------------- reads */

/**
 * Soft-delete tasks: by explicit ids, or every task on one day.
 * Deleted rows keep their content and land in the app's recycle bin.
 */
export function deleteTasks(options, input) {
  const ids = Array.isArray(input?.ids)
    ? input.ids.filter((value) => typeof value === 'string' && value.trim() !== '').map((value) => value.trim())
    : []
  if (ids.length === 0 && input?.all !== true) {
    throw new Error('拒绝删除一整天：请显式传入 all: true，或改为传入要删除的 ids')
  }
  const dayStart = ids.length === 0 ? parseDueDate(input?.date === undefined ? 'today' : input.date) ?? 0 : 0

  const db = openDatabase(options)
  backupDatabase(db, options.databasePath)
  const targets = []
  try {
    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT task_id, task_content FROM todos WHERE deleted = 0 AND task_id IN (${placeholders})`)
        .all(...ids)
      targets.push(...rows)
    } else {
      const conditions = ['deleted = 0']
      const params = {}
      if (dayStart === 0) {
        conditions.push('day_start = 0')
      } else {
        conditions.push('day_start = @dayStart')
        params.dayStart = dayStart
      }
      if (input?.includeCompleted === false) conditions.push('complete = 0')
      const rows = db
        .prepare(`SELECT task_id, task_content FROM todos WHERE ${conditions.join(' AND ')}`)
        .all(params)
      targets.push(...rows)
    }
    if (targets.length > 0) {
      const now = Date.now()
      const update = db.prepare("UPDATE todos SET deleted = 1, update_time = ?, status = 'delete' WHERE task_id = ?")
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const row of targets) update.run(now, row.task_id)
        db.exec('COMMIT')
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // Ignore rollback failures; the original error is what matters.
        }
        throw error
      }
    }
  } finally {
    db.close()
  }

  const warnings = []
  return {
    deletedCount: targets.length,
    date: formatDay(dayStart),
    items: targets.map((row) => `${String(row.task_content ?? '')} · ${String(row.task_id)}`),
    warnings,
  }
}

/* ----------------------------------------------------------------- reads */

/** Read tasks for one day (or the no-date inbox). */
export function queryTasks(options, input) {
  const dateText = input?.date === undefined ? 'today' : input.date
  const dayStart = parseDueDate(dateText) ?? 0
  const limit = Math.min(Math.max(Number(input?.limit) || 100, 1), 200)
  const conditions = ['deleted = 0']
  const params = { limit }
  if (dayStart === 0) {
    conditions.push('day_start = 0')
  } else {
    conditions.push('day_start = @dayStart')
    params.dayStart = dayStart
  }
  if (input?.includeCompleted !== true) conditions.push('complete = 0')
  if (input?.list !== undefined && input.list !== null && input.list !== '') {
    conditions.push('standby_int1 = @categoryId')
    params.categoryId = resolveCategoryId(options.databasePath, input.list, options.defaultCategoryId)
  }
  const db = openDatabase(options)
  try {
    const rows = db
      .prepare(
        `SELECT task_id, task_content, task_describe, complete, task_sort, standby_int1, todo_time, day_start
         FROM todos WHERE ${conditions.join(' AND ')}
         ORDER BY complete ASC, task_sort ASC LIMIT @limit`,
      )
      .all(params)
    return {
      date: dayStart === 0 ? '' : formatDay(dayStart),
      total: rows.length,
      items: rows.map((row) => ({
        id: String(row.task_id),
        title: String(row.task_content ?? ''),
        note: String(row.task_describe ?? ''),
        complete: Boolean(row.complete),
        listId: Number(row.standby_int1 ?? 0),
      })),
    }
  } finally {
    db.close()
  }
}

/** Named lists the app last reported, plus any ids only seen in the database. */
export function listCategories(options) {
  const named = readCategories(options.databasePath)
  return {
    lists: named.map((entry) => ({ id: entry.id, name: entry.name, color: entry.color })),
  }
}

/** Validate and normalize add arguments with the same rules as the database path. */
function prepareAddItems(options, input) {
  const items = Array.isArray(input?.items) ? input.items : []
  if (items.length === 0) throw new Error('items 至少需要一个任务')
  if (items.length > MAX_ITEMS) throw new Error(`单次最多写入 ${MAX_ITEMS} 个任务`)
  const nowDate = new Date()
  const now = nowDate.getTime()
  const fallbackDay = parseDueDate(input?.date === undefined ? 'today' : input.date, nowDate)
  const addToTop = input?.addToTop !== false
  const prepared = items.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`items[${index}] 不是任务对象`)
    const title = normalizeText(item.title ?? '').trim()
    if (!title) throw new Error(`items[${index}].title 不能为空`)
    if (title.length > MAX_TITLE_LENGTH) throw new Error(`items[${index}].title 超过 ${MAX_TITLE_LENGTH} 字`)
    let due = item.dueDate === undefined ? fallbackDay : parseDueDate(item.dueDate, nowDate)
    let dayStart = due === null ? 0 : startOfLocalDay(new Date(due))
    const reminderInput = item.remindAt === undefined ? input?.remindAt : item.remindAt
    const reminder = parseReminderAt(reminderInput, dayStart, nowDate)
    if (reminder !== null && dayStart === 0) {
      dayStart = startOfLocalDay(new Date(reminder))
      due = dayStart
    }
    const categoryId = resolveCategoryId(
      options.databasePath,
      item.list === undefined ? input?.list : item.list,
      options.defaultCategoryId,
    )
    return {
      title,
      note: item.note === undefined || item.note === null ? '' : String(item.note),
      due,
      dayStart,
      reminder,
      categoryId,
    }
  })
  return { prepared, fallbackDay, now, addToTop }
}

/** True when the running app accepts our debugging connection. */
async function appStoreUsable(options) {
  if (!(options.debugPort > 0)) return false
  if (!appProcessRunning(options.appPath)) return false
  return cdpReachable(options.debugPort)
}

/**
 * Prepare the app store for a write. When the app is not running and the
 * plugin is allowed to auto-launch, start it with the debugging port first, so
 * the write goes through the app's own actions and syncs immediately.
 * Returns { usable, note }: `usable` when the app path can be taken, `note` an
 * explanation to surface when the app had to be started (or could not be).
 */
async function ensureAppStore(options) {
  if (await appStoreUsable(options)) return { usable: true, note: '' }
  if (!options.autoLaunch || !(options.debugPort > 0)) return { usable: false, note: '' }
  // A running instance without the port cannot be attached to; the refresh
  // warning already explains how to reopen it.
  if (appProcessRunning(options.appPath)) return { usable: false, note: '' }
  try {
    const launched = await launchApp(options)
    if (launched.debugPort > 0 && (await appStoreUsable(options))) {
      // The window needs a moment to restore its login session; a write that
      // lands before that is rejected by the app.
      const ready = await waitForAppReady(options)
      return {
        usable: true,
        note: ready
          ? '应用原本没有运行，已自动带调试端口启动，写入即时生效。'
          : '已自动启动 Todo清单，但登录状态恢复较慢，本次写入可能改为直写数据库。',
      }
    }
    return { usable: false, note: `已尝试自动启动 Todo清单，但调试端口未就绪：${launched.message}` }
  } catch (error) {
    return { usable: false, note: `自动启动 Todo清单失败，已改为直写数据库：${error.message}` }
  }
}

/** Wait until the app window has restored its store and login session. */
async function waitForAppReady(options, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const ready = await cdpEvaluate(
        options.debugPort,
        `Boolean(window.vuexStore && window.vuexStore.state && window.vuexStore.state.auth && window.vuexStore.state.auth.user)`,
      )
      if (ready === true) return true
    } catch {
      // The window may still be booting; keep polling until the deadline.
    }
    await sleep(500)
  }
  return false
}

/** Read the current version/status of the given tasks from the app's store. */
async function readTaskStates(options, ids) {
  const expression = `(() => {
    const store = window.vuexStore
    if (!store) return JSON.stringify({ ok: false })
    const ids = ${JSON.stringify(ids)}
    const tasks = ids.map((id) => {
      const entry = store.state.todo.todoList.find((item) => item.taskId === id)
      return {
        id,
        version: entry ? entry.version : null,
        status: entry ? entry.status : null,
        deleted: entry ? Boolean(entry.delete) : null,
        complete: entry ? Boolean(entry.complete) : null,
      }
    })
    return JSON.stringify({ ok: true, tasks })
  })()`
  const parsed = JSON.parse(await cdpEvaluate(options.debugPort, expression))
  return parsed.ok ? parsed.tasks : []
}

/** Ask the app to run one sync round now and report its result. */
async function syncAppNow(options) {
  const expression = `(async () => {
    const store = window.vuexStore
    if (!store) return JSON.stringify({ ok: false })
    let sync = null
    try { sync = await store.dispatch('todo/syncTodos', { waitForCompletion: true }) } catch (error) { sync = { success: false } }
    return JSON.stringify({ ok: true, sync })
  })()`
  try {
    return JSON.parse(await cdpEvaluate(options.debugPort, expression, { timeoutMs: 30000 }))
  } catch {
    return { ok: false }
  }
}

/**
 * Confirm a change actually reached the server. The app acknowledges a pushed
 * task by storing the server-assigned version, so a task whose version did not
 * grow only changed locally and would stay invisible to other devices. One
 * extra sync is attempted before a task is reported as stuck.
 */
async function verifyPushed(options, beforeVersions) {
  const ids = Object.keys(beforeVersions)
  const isPushed = (state) => state.version !== null && state.version > (beforeVersions[state.id] ?? 0)
  if (ids.length === 0) return { pushed: [], stuck: [], retried: false, unreachable: false }
  let states
  try {
    states = await readTaskStates(options, ids)
  } catch {
    return { pushed: [], stuck: ids, retried: false, unreachable: true }
  }
  if (states.length > 0 && states.every(isPushed)) {
    return { pushed: states.map((state) => state.id), stuck: [], retried: false, unreachable: false }
  }
  await syncAppNow(options)
  try {
    states = await readTaskStates(options, ids)
  } catch {
    return { pushed: [], stuck: ids, retried: true, unreachable: true }
  }
  return {
    pushed: states.filter(isPushed).map((state) => state.id),
    stuck: states.filter((state) => !isPushed(state)).map((state) => state.id),
    retried: true,
    unreachable: false,
  }
}

/**
 * Add tasks through the running app's own store: it persists them, queues them
 * for sync, and updates the visible list immediately, without a restart.
 */
export async function addTasksViaApp(options, input) {
  const { prepared, fallbackDay } = prepareAddItems(options, input)
  const db = openDatabase(options)
  const accepted = []
  const skipped = []
  let userId = 0
  try {
    const duplicate = db.prepare('SELECT task_id FROM todos WHERE deleted = 0 AND task_content = ? AND day_start = ? LIMIT 1')
    const seen = new Set()
    userId = db
      .prepare('SELECT user_id FROM todos WHERE user_id IS NOT NULL AND user_id <> 0 ORDER BY create_time DESC LIMIT 1')
      .get()?.user_id ?? 0
    for (const entry of prepared) {
      const key = `${entry.dayStart}\u0000${entry.title}`
      if (input?.allowDuplicates !== true && (seen.has(key) || duplicate.get(entry.title, entry.dayStart) !== undefined)) {
        skipped.push(entry.title)
        continue
      }
      seen.add(key)
      accepted.push(entry)
    }
  } finally {
    db.close()
  }
  const summary = {
    addedCount: 0,
    skippedCount: skipped.length,
    date: formatDay(fallbackDay ?? 0),
    items: [],
    skippedTitles: skipped,
    warnings: [],
  }
  if (accepted.length === 0) return summary

  const payloads = accepted.map((entry) => ({
    categoryId: entry.categoryId,
    todoContent: entry.title,
    todoDescription: entry.note,
    todoDate: entry.dayStart,
    todoReminderTime: entry.reminder === null ? 0 : entry.reminder,
    todoDifficultyLevel: options.defaultWorkload,
    userId,
  }))
  const expression = `(async () => {
    const store = window.vuexStore
    if (!store) return JSON.stringify({ ok: false, error: 'no-store' })
    if (!store.state.auth || !store.state.auth.user) return JSON.stringify({ ok: false, error: 'not-logged-in' })
    const payloads = ${JSON.stringify(payloads)}
    const created = []
    const failed = []
    for (let index = 0; index < payloads.length; index += 1) {
      try {
        await store.dispatch('todo/addTodo', payloads[index])
        created.push({ index, id: store.state.todo.lastCreatedTodoTaskId })
      } catch (error) {
        failed.push({ index, message: String((error && error.message) || error) })
      }
    }
    let sync = null
    if (created.length > 0) {
      try { sync = await store.dispatch('todo/syncTodos', { waitForCompletion: true }) } catch (error) { sync = { success: false } }
    }
    return JSON.stringify({ ok: true, created, failed, sync })
  })()`
  const parsed = JSON.parse(await cdpEvaluate(options.debugPort, expression, { timeoutMs: 30000 }))
  if (!parsed.ok) {
    throw new Error(parsed.error === 'not-logged-in' ? 'Todo清单 未登录' : `Todo清单 内写入失败（${parsed.error}）`)
  }
  const createdIds = new Map((parsed.created ?? []).map((entry) => [entry.index, entry.id]))
  const failed = parsed.failed ?? []
  let retriedCount = 0
  if (failed.length > 0) {
    // Only the entries the app rejected go through the database path, so a
    // half-finished app write cannot duplicate the ones it already created.
    const failedEntries = failed.map((entry) => accepted[entry.index]).filter(Boolean)
    const retry = addTasks(options, {
      addToTop: input?.addToTop,
      items: failedEntries.map((entry) => ({
        title: entry.title,
        note: entry.note,
        dueDate: entry.dayStart === 0 ? '' : formatDay(entry.dayStart),
        ...(entry.reminder === null ? {} : { remindAt: formatDateTime(entry.reminder) }),
        list: String(entry.categoryId),
      })),
    })
    retriedCount = retry.addedCount
    summary.warnings.push(
      `有 ${failed.length} 条任务未能在应用内创建，已改为直写数据库：新增 ${retry.addedCount} 条，跳过 ${retry.skippedCount} 条已存在的。`,
    )
  }
  if (createdIds.size > 0 && (!parsed.sync || parsed.sync.success === false)) {
    summary.warnings.push('任务已在应用里创建，但这次同步没有成功；应用下次启动时会再推送。')
  }
  const createdTaskIds = [...createdIds.values()].filter((id) => typeof id === 'string' && id !== '')
  if (createdTaskIds.length > 0) {
    const check = await verifyPushed(options, Object.fromEntries(createdTaskIds.map((id) => [id, 0])))
    if (check.unreachable) {
      summary.warnings.push('任务已创建，但应用在推送前失去响应；同步结果未确认，应用下次启动时会再推送。')
    } else if (check.stuck.length > 0) {
      summary.warnings.push(
        `有 ${check.stuck.length} 条任务已在界面里创建，但应用没有推送成功（版本未推进），其他设备暂时看不到；请保持应用运行后再同步一次。`,
      )
    }
  }
  summary.addedCount = createdIds.size + retriedCount
  summary.items = accepted.map((entry, index) => {
    const day = entry.dayStart ? formatDay(entry.dayStart) : '无日期'
    const remind = entry.reminder === null ? '' : ` · 提醒 ${formatDateTime(entry.reminder)}`
    return `${entry.title}（${day}${remind}） · ${createdIds.get(index) || '直写数据库'}`
  })
  return summary
}

/**
 * Delete tasks through the running app's store, so the deletion is queued for
 * sync and disappears from the visible list immediately.
 */
export async function deleteTasksViaApp(options, input) {
  const ids = Array.isArray(input?.ids)
    ? input.ids.filter((value) => typeof value === 'string' && value.trim() !== '').map((value) => value.trim())
    : []
  if (ids.length === 0 && input?.all !== true) {
    throw new Error('拒绝删除一整天：请显式传入 all: true，或改为传入要删除的 ids')
  }
  const dayStart = ids.length === 0 ? parseDueDate(input?.date === undefined ? 'today' : input.date) ?? 0 : 0
  const db = openDatabase(options)
  let targets = []
  try {
    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(', ')
      targets = db
        .prepare(`SELECT task_id, task_content FROM todos WHERE deleted = 0 AND task_id IN (${placeholders})`)
        .all(...ids)
    } else {
      const conditions = ['deleted = 0']
      const params = {}
      if (dayStart === 0) {
        conditions.push('day_start = 0')
      } else {
        conditions.push('day_start = @dayStart')
        params.dayStart = dayStart
      }
      if (input?.includeCompleted === false) conditions.push('complete = 0')
      targets = db
        .prepare(`SELECT task_id, task_content FROM todos WHERE ${conditions.join(' AND ')}`)
        .all(params)
    }
  } finally {
    db.close()
  }
  if (targets.length === 0) {
    return { deletedCount: 0, date: formatDay(dayStart), items: [], warnings: [] }
  }
  const expression = `(async () => {
    const store = window.vuexStore
    if (!store) return JSON.stringify({ ok: false, error: 'no-store' })
    const ids = ${JSON.stringify(targets.map((row) => String(row.task_id)))}
    const before = {}
    for (const id of ids) {
      const entry = store.state.todo.todoList.find((item) => item.taskId === id)
      before[id] = entry ? entry.version : 0
    }
    let count = 0
    for (const id of ids) {
      const todo = store.state.todo.todoList.find((entry) => entry.taskId === id && !entry.delete)
      if (!todo) continue
      store.commit('todo/deleteTodo', todo)
      count += 1
    }
    let sync = null
    if (count > 0) {
      try { sync = await store.dispatch('todo/syncTodos', { waitForCompletion: true }) } catch (error) { sync = { success: false } }
    }
    return JSON.stringify({ ok: true, count, before, sync })
  })()`
  const parsed = JSON.parse(await cdpEvaluate(options.debugPort, expression, { timeoutMs: 30000 }))
  if (!parsed.ok) throw new Error(`Todo清单 内删除失败（${parsed.error}）`)
  if (parsed.count === 0) throw new Error('应用里找不到这些任务')
  const warnings = []
  const check = await verifyPushed(options, parsed.before ?? {})
  if (check.unreachable) {
    warnings.push('删除已写入本地，但应用在推送前失去响应；同步结果未确认，云端可能仍是未删除状态，请保持应用运行后重试。')
  } else if (check.stuck.length > 0) {
    warnings.push(
      `有 ${check.stuck.length} 条删除只写进了本地，应用没有推送成功（版本未推进），云端仍是未删除状态；请保持应用运行后重试。`,
    )
  }
  return {
    deletedCount: parsed.count,
    date: formatDay(dayStart),
    items: targets.map((row) => `${String(row.task_content ?? '')} · ${String(row.task_id)}`),
    warnings,
  }
}

/**
 * Resolve which tasks an input names: explicit ids, or task text matched
 * exactly first and as a substring second, optionally limited to one day.
 * Only unfinished, undeleted rows qualify.
 */
function resolveCompleteTargets(options, input) {
  const clean = (value) => (typeof value === 'string' ? value.trim() : '')
  const ids = Array.isArray(input?.ids) ? input.ids.map(clean).filter((value) => value !== '') : []
  const wanted = []
  if (Array.isArray(input?.titles)) {
    for (const value of input.titles) {
      const title = clean(value)
      if (title !== '' && !wanted.includes(title)) wanted.push(title)
    }
  }
  const single = clean(input?.title)
  if (single !== '' && !wanted.includes(single)) wanted.push(single)
  if (ids.length === 0 && wanted.length === 0) {
    throw new Error('请传入要完成的任务 ids，或至少一个 title')
  }
  const dayStart = input?.date === undefined ? null : parseDueDate(input.date)
  const db = openDatabase(options)
  const found = new Map()
  try {
    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT task_id, task_content, day_start, complete FROM todos `
          + `WHERE deleted = 0 AND task_id IN (${placeholders})`,
        )
        .all(...ids)
      for (const row of rows) found.set(String(row.task_id), row)
    }
    for (const title of wanted) {
      const conditions = ['deleted = 0', 'task_content = ?']
      const params = [title]
      if (dayStart !== null) {
        conditions.push('day_start = ?')
        params.push(dayStart)
      }
      let row = db
        .prepare(`SELECT task_id, task_content, day_start, complete FROM todos WHERE ${conditions.join(' AND ')} ORDER BY day_start DESC LIMIT 1`)
        .get(...params)
      if (row === undefined) {
        const likeConditions = ['deleted = 0', 'task_content LIKE ?']
        const likeParams = [`%${title}%`]
        if (dayStart !== null) {
          likeConditions.push('day_start = ?')
          likeParams.push(dayStart)
        }
        row = db
          .prepare(`SELECT task_id, task_content, day_start, complete FROM todos WHERE ${likeConditions.join(' AND ')} ORDER BY day_start DESC LIMIT 1`)
          .get(...likeParams)
      }
      if (row !== undefined) found.set(String(row.task_id), row)
    }
  } finally {
    db.close()
  }
  return [...found.values()]
}

/**
 * Complete tasks by clicking their checkbox in the running app window. This is
 * the only path that reaches the account: the app queues a push for its own
 * interactions, while rows written straight into the database are ignored by
 * its sync engine.
 */
export async function completeTasksViaApp(options, input) {
  const targets = resolveCompleteTargets(options, input)
  const summary = { completedCount: 0, items: [], warnings: [] }
  if (targets.length === 0) return summary
  const ids = targets.map((row) => String(row.task_id))
  const byId = new Map(targets.map((row) => [String(row.task_id), String(row.task_content ?? '')]))
  const expression = `(async () => {
    const store = window.vuexStore
    if (!store) return JSON.stringify({ ok: false, error: 'no-store' })
    if (!store.state.auth || !store.state.auth.user) return JSON.stringify({ ok: false, error: 'not-logged-in' })
    const ids = ${JSON.stringify(ids)}
    const before = {}
    const clicked = []
    const missing = []
    for (const id of ids) {
      const todo = store.state.todo.todoList.find((item) => item.taskId === id && !item.delete)
      if (!todo) { missing.push(id); continue }
      if (todo.complete) { clicked.push(id); continue }
      const row = document.querySelector('.todo-list-item[data-task-id="' + id + '"]')
      const box = row ? row.querySelector('input[type="checkbox"]') : null
      if (!box) { missing.push(id); continue }
      before[id] = todo.version
      box.click()
      clicked.push(id)
    }
    let sync = null
    if (clicked.length > 0) {
      try { sync = await store.dispatch('todo/syncTodos', { waitForCompletion: true }) } catch (error) { sync = { success: false } }
    }
    return JSON.stringify({ ok: true, clicked, missing, before, sync })
  })()`
  const parsed = JSON.parse(await cdpEvaluate(options.debugPort, expression, { timeoutMs: 30000 }))
  if (!parsed.ok) {
    throw new Error(parsed.error === 'not-logged-in' ? 'Todo清单 未登录' : `Todo清单 内完成失败（${parsed.error}）`)
  }
  const clickedIds = parsed.clicked ?? []
  const missingIds = parsed.missing ?? []
  if (clickedIds.length === 0) {
    throw new Error('应用界面里找不到这些任务：确认它们属于当前显示的日期视图')
  }
  await sleep(300)
  const states = await readTaskStates(options, clickedIds)
  const doneIds = states.filter((state) => state.complete === true).map((state) => state.id)
  summary.completedCount = doneIds.length
  summary.items = doneIds.map((id) => `${byId.get(id) ?? ''} · ${id}`)
  if (missingIds.length > 0) {
    summary.warnings.push(
      `有 ${missingIds.length} 条任务不在应用当前显示的列表里，可能属于其他日期：切到那一天再试，或在界面上直接勾选。`,
    )
  }
  if (doneIds.length !== clickedIds.length) {
    summary.warnings.push(`有 ${clickedIds.length - doneIds.length} 条任务点击后仍未显示为已完成，请在界面里确认。`)
  }
  const check = await verifyPushed(options, parsed.before ?? {})
  if (check.unreachable) {
    summary.warnings.push('完成已在本地生效，但应用在推送前失去响应；云端是否更新未确认，请保持应用运行后再同步一次。')
  } else if (check.stuck.length > 0) {
    summary.warnings.push(
      `有 ${check.stuck.length} 条完成只写进了本地，应用没有推送成功（版本未推进），其他设备暂时看不到；请保持应用运行后再同步一次。`,
    )
  } else if (parsed.sync && parsed.sync.success === false) {
    summary.warnings.push('完成已在应用里生效，但这次同步没有成功；应用下次启动时会再推送。')
  }
  return summary
}

/**
 * Degraded path for a closed app: write the completion into the database.
 * The app reads it on its next start, but its sync engine never uploads a row
 * changed outside the app, so the account keeps the old state.
 */
export function completeTasksDirect(options, input) {
  const targets = resolveCompleteTargets(options, input)
  const summary = { completedCount: 0, items: [], warnings: [] }
  if (targets.length === 0) return summary
  const db = openDatabase(options)
  try {
    const now = Date.now()
    let version = Number(db.prepare('SELECT MAX(version) AS v FROM todos').get()?.v ?? 0)
    const update = db.prepare(
      'UPDATE todos SET complete = 1, update_time = ?, version = ?, status = ?, sync_time = 0 WHERE task_id = ? AND deleted = 0',
    )
    for (const row of targets) {
      version += 1
      update.run(now, version, 'sync', String(row.task_id))
      summary.items.push(`${String(row.task_content ?? '')} · ${String(row.task_id)}`)
    }
    db.prepare("UPDATE meta SET value = ? WHERE key = 'todosVersion'").run(String(version))
  } finally {
    db.close()
  }
  summary.completedCount = summary.items.length
  summary.warnings.push(
    '这次完成是直写数据库的：云端不会同步（应用的推送只认它自己的操作），界面要等应用下次启动才更新。',
  )
  return summary
}

/* ----------------------------------------------------------------- tools */

function toolText(lines) {
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Append the outcome of trying to refresh a running app window. */
async function withUiRefresh(options, value) {
  const refresh = await refreshAppUi(options)
  if (refresh === 'debug-disabled') {
    value.warnings.push('插件配置的 debugPort 为 0，实时刷新已关闭；改动会在 Todo清单 下次启动时出现。')
  } else if (refresh === 'no-debug-port') {
    value.warnings.push(
      'Todo清单 正在运行，但这次是普通方式启动的，改动不会立即显示：用 todo_app_launch（restart: true）重新打开一次，之后就能实时刷新。',
    )
  } else if (refresh === 'failed') {
    value.warnings.push('已尝试刷新 Todo清单 界面但失败，界面可能仍是旧列表。')
  }
  return value
}

function createAddTool(options) {
  return {
    name: 'todo_app_add',
    description:
      'Add planned tasks to the Todo清单 (todo-list) app installed on this computer. '
      + 'When the app is running with its debugging port, tasks are created through the app itself, so they show up and sync immediately; otherwise they are written into its database and sync on the app\'s next start. '
      + 'If the app is closed, it is started automatically with the debugging port first (config autoLaunch: false disables this). '
      + 'Tasks can carry a reminder time that the app rings at. '
      + 'Use todo_app_lists for list names and todo_app_query to check what already exists.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'Tasks to add, in display order.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Task text shown in the list.' },
              note: { type: 'string', description: 'Optional description shown under the task.' },
              dueDate: {
                type: 'string',
                description: 'YYYY-MM-DD, today, tomorrow, or none for no date. Omit to use the call\'s date.',
              },
              remindAt: {
                type: 'string',
                description: 'Reminder time for this task: HH:mm on its date, or YYYY-MM-DD HH:mm. Omit for no reminder.',
              },
              list: { type: 'string', description: 'List name or numeric list id. Omit to use the call\'s list.' },
            },
            required: ['title'],
            additionalProperties: false,
          },
        },
        date: {
          type: 'string',
          description: 'Default day for tasks without dueDate: YYYY-MM-DD, today, tomorrow, or none. Defaults to today.',
        },
        remindAt: {
          type: 'string',
          description: 'Default reminder time for tasks without their own: HH:mm on the task date, or YYYY-MM-DD HH:mm.',
        },
        list: { type: 'string', description: 'Default list name or id for tasks without their own list. Defaults to 无清单.' },
        addToTop: {
          type: 'boolean',
          description: 'Place new tasks at the top of their day (default true) instead of the bottom.',
        },
        allowDuplicates: {
          type: 'boolean',
          description: 'Add tasks even when the same text already exists on the same day. Default false.',
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          addedCount: { type: 'integer' },
          skippedCount: { type: 'integer' },
          date: { type: 'string' },
          items: { type: 'array', items: { type: 'string' } },
          skippedTitles: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['addedCount', 'skippedCount', 'date', 'items', 'skippedTitles', 'warnings'],
        additionalProperties: false,
      },
      render(_args, value) {
        const lines = []
        if (value.addedCount > 0) {
          lines.push(`Added ${value.addedCount} task(s) to Todo清单${value.date ? ` for ${value.date}` : ''}:`)
          for (const item of value.items) lines.push(`- ${item}`)
        } else {
          lines.push('Nothing was added.')
        }
        if (value.skippedCount > 0) {
          lines.push(`Skipped ${value.skippedCount} existing task(s): ${value.skippedTitles.join('; ')}`)
        }
        for (const warning of value.warnings) lines.push(`Note: ${warning}`)
        return toolText(lines)
      },
    },
    async execute(args) {
      const input = args ?? {}
      const ensured = await ensureAppStore(options)
      if (ensured.usable) {
        try {
          const value = await addTasksViaApp(options, input)
          if (ensured.note) value.warnings.push(ensured.note)
          return value
        } catch (error) {
          const value = addTasks(options, input)
          value.warnings.push(`通过应用写入失败，已改为直写数据库：${error.message}`)
          if (ensured.note) value.warnings.push(ensured.note)
          return withUiRefresh(options, value)
        }
      }
      const value = withUiRefresh(options, addTasks(options, input))
      if (ensured.note) value.warnings.push(ensured.note)
      return value
    },
  }
}

function createQueryTool(options) {
  return {
    name: 'todo_app_query',
    description:
      'Read tasks from the Todo清单 (todo-list) app on this computer for one day, to check plans or avoid duplicates before adding tasks. '
      + 'Reads the app\'s local database directly and does not change it.',
    parameters: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: 'YYYY-MM-DD, today, tomorrow, or none for the no-date inbox. Defaults to today.',
        },
        list: { type: 'string', description: 'Optional list name or numeric id to restrict the result.' },
        includeCompleted: { type: 'boolean', description: 'Include completed tasks. Default false.' },
        limit: { type: 'integer', description: 'Maximum tasks to return, 1-200. Default 100.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          date: { type: 'string' },
          total: { type: 'integer' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                note: { type: 'string' },
                complete: { type: 'boolean' },
                listId: { type: 'integer' },
              },
              required: ['id', 'title', 'note', 'complete', 'listId'],
              additionalProperties: false,
            },
          },
        },
        required: ['date', 'total', 'items'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (value.total === 0) {
          return toolText([`No tasks${value.date ? ` on ${value.date}` : ' without a date'}.`])
        }
        const lines = [`${value.total} task(s)${value.date ? ` on ${value.date}` : ' without a date'}:`]
        for (const item of value.items) {
          lines.push(`- ${item.complete ? '[x]' : '[ ]'} ${item.title} · ${item.id}`)
        }
        return toolText(lines)
      },
    },
    async execute(args) {
      return queryTasks(options, args ?? {})
    },
  }
}

function createListsTool(options) {
  return {
    name: 'todo_app_lists',
    description:
      'List the named lists (清单) of the Todo清单 (todo-list) app on this computer, for choosing where todo_app_add should put tasks.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          lists: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                name: { type: 'string' },
                color: { type: 'string' },
              },
              required: ['id', 'name', 'color'],
              additionalProperties: false,
            },
          },
        },
        required: ['lists'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (value.lists.length === 0) {
          return toolText(['No named lists found; tasks fall back to 无清单 (id 0).'])
        }
        return toolText([
          'Lists:',
          ...value.lists.map((entry) => `- ${entry.name || '(unnamed)'} · id ${entry.id}`),
        ])
      },
    },
    async execute() {
      return listCategories(options)
    },
  }
}

function createDeleteTool(options) {
  return {
    name: 'todo_app_delete',
    description:
      'Soft-delete tasks in the Todo清单 (todo-list) app: explicit task ids, or every task on one day when all is true. '
      + 'Deleted tasks move to the app\'s recycle bin and the deletion syncs to the account. '
      + 'Use todo_app_query first, because this removes real user data.',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Task ids to delete. When present, date and all are ignored.',
        },
        all: {
          type: 'boolean',
          description: 'Set true to delete every task on the selected day. Required when ids is omitted.',
        },
        date: {
          type: 'string',
          description: 'Day whose tasks are deleted: YYYY-MM-DD, today, tomorrow, or none. Defaults to today.',
        },
        includeCompleted: {
          type: 'boolean',
          description: 'Include completed tasks when deleting a whole day. Default true.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          deletedCount: { type: 'integer' },
          date: { type: 'string' },
          items: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['deletedCount', 'date', 'items', 'warnings'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (value.deletedCount === 0) {
          return toolText(['No matching tasks to delete.'])
        }
        return toolText([
          `Deleted ${value.deletedCount} task(s)${value.date ? ` on ${value.date}` : ''} (still in the Todo清单 recycle bin):`,
          ...value.items.map((item) => `- ${item}`),
          ...value.warnings.map((warning) => `Note: ${warning}`),
        ])
      },
    },
    async execute(args) {
      const input = args ?? {}
      if (await appStoreUsable(options)) {
        try {
          return await deleteTasksViaApp(options, input)
        } catch (error) {
          const value = deleteTasks(options, input)
          value.warnings.push(`通过应用删除失败，已改为直写数据库：${error.message}`)
          return withUiRefresh(options, value)
        }
      }
      return withUiRefresh(options, deleteTasks(options, input))
    },
  }
}

function createCompleteTool(options) {
  return {
    name: 'todo_app_complete',
    description:
      'Mark tasks as completed in the Todo清单 (todo-list) app. '
      + 'This clicks the task\'s checkbox in the running app window, which is the only path the app synchronises: it persists the change, pushes it to the account and updates the list immediately. '
      + 'Give task ids, or a title (exact match first, then a substring) plus an optional date. '
      + 'The task must be visible in the app\'s current day view; otherwise switch the app to that day first. '
      + 'Use todo_app_query to find ids. When the app cannot be reached, the completion is written to the database only, and the result says it did not sync.',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Task ids to complete, as returned by todo_app_query.',
        },
        title: {
          type: 'string',
          description: 'Task text to complete: exact match first, then a substring match.',
        },
        titles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Several task texts to complete in one call.',
        },
        date: {
          type: 'string',
          description: 'Restrict title matches to this day: YYYY-MM-DD, today, tomorrow, or none. Defaults to any day.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          completedCount: { type: 'integer' },
          items: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['completedCount', 'items', 'warnings'],
        additionalProperties: false,
      },
      render(_args, value) {
        const lines = value.completedCount === 0
          ? ['No matching unfinished task to complete.']
          : [
            `Completed ${value.completedCount} task(s) in Todo清单:`,
            ...value.items.map((item) => `- ${item}`),
          ]
        for (const warning of value.warnings) lines.push(`Note: ${warning}`)
        return toolText(lines)
      },
    },
    async execute(args) {
      const input = args ?? {}
      const ensured = await ensureAppStore(options)
      if (ensured.usable) {
        try {
          const value = await completeTasksViaApp(options, input)
          if (ensured.note) value.warnings.push(ensured.note)
          return value
        } catch (error) {
          const value = completeTasksDirect(options, input)
          value.warnings.push(`通过应用完成失败，已改为直写数据库：${error.message}`)
          if (ensured.note) value.warnings.push(ensured.note)
          return withUiRefresh(options, value)
        }
      }
      const value = completeTasksDirect(options, input)
      if (ensured.note) value.warnings.push(ensured.note)
      return withUiRefresh(options, value)
    },
  }
}

function createLaunchTool(options) {
  return {
    name: 'todo_app_launch',
    description:
      'Start the Todo清单 (todo-list) app on this computer with a local debugging port, so tasks written by the agent appear in its open window immediately. '
      + 'With restart true, close an instance that was started normally and reopen it with the port.',
    parameters: {
      type: 'object',
      properties: {
        restart: {
          type: 'boolean',
          description: 'Close a running instance and reopen it with the debugging port. Default false.',
        },
        closeAfterMinutes: {
          type: 'number',
          description: 'Close the app this many minutes from now. Omit to leave it running.',
        },
        closeAt: {
          type: 'string',
          description: 'Close the app at this clock time: HH:mm, or YYYY-MM-DD HH:mm. A time that already passed means tomorrow.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          started: { type: 'boolean' },
          running: { type: 'boolean' },
          debugPort: { type: 'integer' },
          message: { type: 'string' },
          closeScheduledAt: { type: 'string' },
        },
        required: ['started', 'running', 'debugPort', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return toolText([value.message])
      },
    },
    async execute(args) {
      const value = await launchApp(options, args ?? {})
      const scheduled = scheduleAppClose(options, args ?? {})
      if (scheduled) {
        value.closeScheduledAt = scheduled.toLocaleString('zh-CN')
        value.message += ` 计划在 ${value.closeScheduledAt} 自动关闭。`
      }
      return value
    },
  }
}

function createShortcutTool(options) {
  return {
    name: 'todo_app_shortcuts',
    description:
      'Give the desktop and Start Menu shortcuts of Todo清单 a local debugging-port argument, so starting it from the icon also enables live UI refresh. '
      + 'Without apply it only reports the shortcuts it finds. A .dsh-backup copy is kept beside every edited shortcut. '
      + 'Set elevate to also update shortcuts in system folders, which shows one administrator (UAC) prompt.',
    parameters: {
      type: 'object',
      properties: {
        apply: {
          type: 'boolean',
          description: 'Change the shortcuts. Default false only reports them.',
        },
        elevate: {
          type: 'boolean',
          description: 'Ask for administrator approval (UAC) when a shortcut lives in a system folder such as the public desktop or the all-users Start Menu.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          applied: { type: 'boolean' },
          port: { type: 'integer' },
          count: { type: 'integer' },
          items: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['applied', 'port', 'count', 'items', 'warnings'],
        additionalProperties: false,
      },
      render(_args, value) {
        const lines = value.count === 0
          ? ['No Todo清单 shortcuts found.']
          : [
              `${value.applied ? 'Checked and updated' : 'Found'} ${value.count} shortcut(s) for port ${value.port}:`,
              ...value.items.map((item) => `- ${item}`),
            ]
        lines.push(...value.warnings.map((warning) => `Note: ${warning}`))
        return toolText(lines)
      },
    },
    async execute(args) {
      return syncShortcutPort(options, args ?? {})
    },
  }
}

function createCloseTool(options) {
  return {
    name: 'todo_app_close',
    description:
      'Close the Todo清单 (todo-list) app on this computer. Tries a normal window close first and forces the process only if it stays open. '
      + 'Reminders do not fire while the app is closed.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          closed: { type: 'boolean' },
          wasRunning: { type: 'boolean' },
          forced: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['closed', 'wasRunning', 'forced', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return toolText([value.message])
      },
    },
    async execute() {
      return closeApp(options)
    },
  }
}

/** Cordis plugin entry. */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  ctx.tools.register(createAddTool(options))
  ctx.tools.register(createQueryTool(options))
  ctx.tools.register(createListsTool(options))
  ctx.tools.register(createDeleteTool(options))
  ctx.tools.register(createCompleteTool(options))
  ctx.tools.register(createLaunchTool(options))
  ctx.tools.register(createShortcutTool(options))
  ctx.tools.register(createCloseTool(options))
}
