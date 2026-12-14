import { MAX_ITEMS, MAX_TITLE_LENGTH } from './config.js'
import { formatDay, formatDateTime, parseDueDate, parseReminderAt, startOfLocalDay } from './dates.js'
import { openDatabase, backupDatabase } from './db.js'
import { randomSuffix, normalizeText } from './util.js'
import { readCategories, resolveCategoryId } from './categories.js'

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
  if (added.length > 0) {
    warnings.push('任务已直写本地数据库，尚未上传到账号；用 todo_app_sync 或 todo_app_launch 让应用同步后才会生效。')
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
  if (targets.length > 0) {
    warnings.push('删除已直写本地数据库，尚未上传到账号；用 todo_app_sync 或 todo_app_launch 让应用同步后才会生效。')
  }
  return {
    deletedCount: targets.length,
    date: formatDay(dayStart),
    items: targets.map((row) => `${String(row.task_content ?? '')} · ${String(row.task_id)}`),
    warnings,
  }
}

/* ----------------------------------------------------------- sync status */

/**
 * Local changes the app has not pushed to the account yet. The app marks a
 * row 'sync' only after the server acknowledged it; 'add', 'update' and
 * 'delete' are waiting states.
 */
export function pendingSyncTasks(options, limit = 100) {
  const db = openDatabase(options)
  try {
    return db
      .prepare("SELECT task_id, task_content, status, deleted FROM todos WHERE status <> 'sync' ORDER BY update_time DESC LIMIT ?")
      .all(limit)
      .map((row) => ({
        id: String(row.task_id),
        title: String(row.task_content ?? ''),
        status: String(row.status ?? ''),
        deleted: Boolean(row.deleted),
      }))
  } finally {
    db.close()
  }
}

/**
 * The persisted state of the given tasks, read straight from the database
 * file. The app's in-memory store can already report a newer version while
 * the acknowledgement never reaches disk (e.g. the app is closed right after
 * syncing), so sync results are confirmed against these rows.
 */
export function readSyncStates(options, ids) {
  if (ids.length === 0) return []
  const db = openDatabase(options)
  try {
    const placeholders = ids.map(() => '?').join(', ')
    return db
      .prepare(`SELECT task_id, status, deleted, complete FROM todos WHERE task_id IN (${placeholders})`)
      .all(...ids)
      .map((row) => ({
        id: String(row.task_id),
        status: String(row.status ?? ''),
        deleted: Boolean(row.deleted),
        complete: Boolean(row.complete),
        synced: row.status === 'sync',
      }))
  } finally {
    db.close()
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
export function prepareAddItems(options, input) {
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
