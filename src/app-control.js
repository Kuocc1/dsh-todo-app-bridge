import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { parseReminderAt } from './dates.js'
import { sleep } from './util.js'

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
export function appProcessRunning(appPath) {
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
