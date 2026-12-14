/**
 * Host half of the Todo清单 bridge — plugin entry point.
 *
 * Todo清单 (package name `todo-list`, https://todo.evestudio.cn) keeps its tasks
 * in a SQLite file at `%APPDATA%\todo-list\todos.db`. This plugin reads that
 * file and writes tasks into it, and it drives the running app window over its
 * Chromium debugging port for the changes the app only accepts from itself.
 *
 * Layout:
 *   src/config.js        plugin configuration and constants
 *   src/dates.js         local-day parsing and formatting
 *   src/db.js            database connection and snapshot backup
 *   src/categories.js    the app's list (清单) catalog
 *   src/util.js          small shared helpers
 *   src/tasks.js         task reads/writes against the database
 *   src/app-control.js   launching, closing and inspecting the app process
 *   src/app-store.js     operations that go through the app window itself
 *   src/shortcuts.js     desktop/Start Menu shortcut rewriting
 *   src/tools/           one factory per model-facing tool
 */

import { resolveOptions } from './src/config.js'
import { createTools } from './src/tools/index.js'

export const name = 'todo-app-bridge'
export const inject = ['tools']

/** Cordis plugin entry. */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  for (const tool of createTools(options)) ctx.tools.register(tool)
}
