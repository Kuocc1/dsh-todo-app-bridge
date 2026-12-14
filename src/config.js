import path from 'node:path'

const APP_FOLDER = 'todo-list'
const DATABASE_NAME = 'todos.db'
export const BACKUP_SUFFIX = '.dsh-backup'
export const BACKUP_INTERVAL_MS = 6 * 60 * 60 * 1000
export const MAX_ITEMS = 50
export const MAX_TITLE_LENGTH = 500
const DEFAULT_APP_PATH = 'D:\\Todo清单\\todo-list\\Todo清单.exe'
const DEFAULT_DEBUG_PORT = 9333
export const RANDOM_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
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
