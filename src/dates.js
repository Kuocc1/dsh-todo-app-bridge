/* ------------------------------------------------------------------ dates */

function pad(value) {
  return String(value).padStart(2, '0')
}

/** Local midnight of the given date, in epoch milliseconds. */
export function startOfLocalDay(date) {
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
