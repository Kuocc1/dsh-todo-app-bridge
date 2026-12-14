import fs from 'node:fs'
import path from 'node:path'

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
