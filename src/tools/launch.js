import { toolText } from './shared.js'
import { launchApp, scheduleAppClose } from '../app-control.js'
import { flushPendingSync, waitForAppReady } from '../app-store.js'

export function createLaunchTool(options) {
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
      if (value.debugPort > 0) {
        // A fresh window needs a moment before its store and login session are
        // back; then push anything that never reached the account earlier.
        const ready = await waitForAppReady(options, 10000)
        if (ready) {
          const flushed = await flushPendingSync(options)
          if (flushed.pendingBefore > 0) {
            value.message += flushed.remaining === 0
              ? ` 已补同步 ${flushed.synced} 条之前未上传的本地改动。`
              : ` 还有 ${flushed.remaining} 条本地改动没有同步成功，请保持应用运行后重试 todo_app_sync。`
          }
        }
      }
      return value
    },
  }
}
