import { sleep } from './util.js'
import { formatDay, formatDateTime, parseDueDate } from './dates.js'
import { openDatabase } from './db.js'
import { appProcessRunning, cdpEvaluate, cdpReachable, launchApp } from './app-control.js'
import { addTasks, deleteTasks, prepareAddItems, pendingSyncTasks, readSyncStates } from './tasks.js'

export async function appStoreUsable(options) {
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
export async function ensureAppStore(options) {
  if (await appStoreUsable(options)) {
    const flushed = await flushPendingSync(options)
    return { usable: true, note: flushNote(flushed) }
  }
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
      const flushed = ready ? await flushPendingSync(options) : null
      const notes = [
        ready
          ? '应用原本没有运行，已自动带调试端口启动，写入即时生效。'
          : '已自动启动 Todo清单，但登录状态恢复较慢，本次写入可能改为直写数据库。',
        flushNote(flushed),
      ]
      return { usable: true, note: notes.filter(Boolean).join(' ') }
    }
    return { usable: false, note: `已尝试自动启动 Todo清单，但调试端口未就绪：${launched.message}` }
  } catch (error) {
    return { usable: false, note: `自动启动 Todo清单失败，已改为直写数据库：${error.message}` }
  }
}

function flushNote(flushed) {
  if (!flushed || flushed.pendingBefore === 0) return ''
  if (flushed.remaining === 0) return `已补同步 ${flushed.synced} 条之前未上传的本地改动。`
  return `还有 ${flushed.remaining} 条之前未上传的本地改动没有同步成功，可用 todo_app_sync 再试。`
}

/** Wait until the app window has restored its store and login session. */
export async function waitForAppReady(options, timeoutMs = 20000) {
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
export async function syncAppNow(options) {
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
 * Push whatever is still waiting in the local database. Returns the counts of
 * unsynced rows read from disk before and after the attempt.
 */
export async function flushPendingSync(options) {
  const before = pendingSyncTasks(options)
  if (before.length === 0) {
    return { ran: false, success: true, pendingBefore: 0, pendingAfter: 0, synced: 0, remaining: 0, items: [] }
  }
  if (!(await appStoreUsable(options))) {
    return {
      ran: false,
      success: false,
      pendingBefore: before.length,
      pendingAfter: before.length,
      synced: 0,
      remaining: before.length,
      items: before,
    }
  }
  const result = await syncAppNow(options)
  await sleep(400)
  const after = pendingSyncTasks(options)
  return {
    ran: true,
    success: result.ok !== false && (!result.sync || result.sync.success !== false),
    pendingBefore: before.length,
    pendingAfter: after.length,
    synced: Math.max(0, before.length - after.length),
    remaining: after.length,
    items: after,
  }
}

/**
 * Confirm a change against the database rows (not the renderer's memory).
 * `isApplied(state)` tells whether a row shows the expected, synced state.
 * When some rows still wait, one more app sync is attempted before giving up.
 */
async function confirmSyncedOnDisk(options, ids, isApplied) {
  const pendingOf = () => {
    const states = readSyncStates(options, ids)
    return ids.filter((id) => !isApplied(states.find((state) => state.id === id)))
  }
  await sleep(350)
  let pending = pendingOf()
  if (pending.length === 0) return { pending: [], retried: false }
  await syncAppNow(options)
  await sleep(450)
  pending = pendingOf()
  return { pending, retried: true }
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
    const { pending } = await confirmSyncedOnDisk(
      options,
      createdTaskIds,
      (state) => Boolean(state && state.synced && !state.deleted),
    )
    if (pending.length > 0) {
      summary.warnings.push(
        `有 ${pending.length} 条任务已在界面里创建，但数据库显示还没有同步到账号（仍待推送）；请保持应用运行，再用 todo_app_sync 重试。`,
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
  // The renderer's version can run ahead of what reached disk when the app is
  // closed right after syncing, so confirm the rows themselves: a deletion is
  // finished only once the database shows deleted = 1 AND status = 'sync'.
  const { pending, retried } = await confirmSyncedOnDisk(
    options,
    targets.map((row) => String(row.task_id)),
    (state) => Boolean(state && state.deleted && state.synced),
  )
  if (pending.length > 0) {
    warnings.push(
      `有 ${pending.length} 条删除只写进了本地：数据库显示还没有同步到账号${retried ? '（已自动重试同步一次）' : ''}。请保持 Todo清单 运行，再用 todo_app_sync 或 todo_app_launch 重试。`,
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
