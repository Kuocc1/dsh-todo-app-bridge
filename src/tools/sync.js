import { toolText } from './shared.js'
import { ensureAppStore, flushPendingSync } from '../app-store.js'
import { pendingSyncTasks } from '../tasks.js'

/**
 * Report and flush local Todo清单 changes that never reached the account —
 * for example a delete whose sync did not finish because the app closed right
 * after the row was written.
 */
export function createSyncTool(options) {
  return {
    name: 'todo_app_sync',
    description:
      'Check for Todo清单 changes that were written locally but have not reached the account yet '
      + '(for example a delete saved when the app closed before syncing), and push them by asking the app to sync. '
      + 'Starts the app with the debugging port first when it is closed and autoLaunch is on. '
      + 'Use this after a write reported an unsynced warning.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          pendingBefore: { type: 'integer' },
          pendingAfter: { type: 'integer' },
          synced: { type: 'integer' },
          remaining: { type: 'integer' },
          items: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
        },
        required: ['pendingBefore', 'pendingAfter', 'synced', 'remaining', 'items', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return toolText([value.message])
      },
    },
    async execute() {
      const before = pendingSyncTasks(options)
      if (before.length === 0) {
        return { pendingBefore: 0, pendingAfter: 0, synced: 0, remaining: 0, items: [], message: '没有待同步的本地改动。' }
      }
      const ensured = await ensureAppStore(options)
      await flushPendingSync(options)
      const remaining = pendingSyncTasks(options)
      const lines = []
      if (remaining.length === 0) {
        lines.push(`已同步 ${before.length} 条待上传的本地改动。`)
      } else {
        lines.push(`还有 ${remaining.length} 条本地改动没有同步到账号：`)
        for (const row of remaining) lines.push(`- ${row.title || '(无标题)'} · ${row.id}（${row.status}）`)
        lines.push('请保持 Todo清单 运行并联网后重试 todo_app_sync。')
        if (ensured.note) lines.push(ensured.note)
      }
      return {
        pendingBefore: before.length,
        pendingAfter: remaining.length,
        synced: Math.max(0, before.length - remaining.length),
        remaining: remaining.length,
        items: remaining.map((row) => `${row.title} · ${row.id}（${row.status}）`),
        message: lines.join('\n'),
      }
    },
  }
}
