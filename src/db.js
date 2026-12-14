import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { BACKUP_SUFFIX, BACKUP_INTERVAL_MS } from './config.js'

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
export function backupDatabase(db, databasePath) {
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
