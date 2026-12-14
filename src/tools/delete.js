import { toolText, withUiRefresh } from './shared.js'
import { ensureAppStore, deleteTasksViaApp } from '../app-store.js'
import { deleteTasks } from '../tasks.js'

export function createDeleteTool(options) {
  return {
    name: 'todo_app_delete',
    description:
      'Soft-delete tasks in the Todo清单 (todo-list) app: explicit task ids, or every task on one day when all is true. '
      + 'Deleted tasks move to the app\'s recycle bin and the deletion syncs to the account. '
      + 'Use todo_app_query first, because this removes real user data.',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Task ids to delete. When present, date and all are ignored.',
        },
        all: {
          type: 'boolean',
          description: 'Set true to delete every task on the selected day. Required when ids is omitted.',
        },
        date: {
          type: 'string',
          description: 'Day whose tasks are deleted: YYYY-MM-DD, today, tomorrow, or none. Defaults to today.',
        },
        includeCompleted: {
          type: 'boolean',
          description: 'Include completed tasks when deleting a whole day. Default true.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          deletedCount: { type: 'integer' },
          date: { type: 'string' },
          items: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['deletedCount', 'date', 'items', 'warnings'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (value.deletedCount === 0) {
          return toolText(['No matching tasks to delete.'])
        }
        return toolText([
          `Deleted ${value.deletedCount} task(s)${value.date ? ` on ${value.date}` : ''} (still in the Todo清单 recycle bin):`,
          ...value.items.map((item) => `- ${item}`),
          ...value.warnings.map((warning) => `Note: ${warning}`),
        ])
      },
    },
    async execute(args) {
      const input = args ?? {}
      const ensured = await ensureAppStore(options)
      if (ensured.usable) {
        try {
          const value = await deleteTasksViaApp(options, input)
          if (ensured.note) value.warnings.push(ensured.note)
          return value
        } catch (error) {
          const value = deleteTasks(options, input)
          value.warnings.push(`通过应用删除失败，已改为直写数据库：${error.message}`)
          if (ensured.note) value.warnings.push(ensured.note)
          return withUiRefresh(options, value)
        }
      }
      const value = withUiRefresh(options, deleteTasks(options, input))
      if (ensured.note) value.warnings.push(ensured.note)
      return value
    },
  }
}
