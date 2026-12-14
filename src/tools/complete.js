import { toolText, withUiRefresh } from './shared.js'
import { ensureAppStore, completeTasksViaApp, completeTasksDirect } from '../app-store.js'

export function createCompleteTool(options) {
  return {
    name: 'todo_app_complete',
    description:
      'Mark tasks as completed in the Todo清单 (todo-list) app. '
      + 'This clicks the task\'s checkbox in the running app window, which is the only path the app synchronises: it persists the change, pushes it to the account and updates the list immediately. '
      + 'Give task ids, or a title (exact match first, then a substring) plus an optional date. '
      + 'The task must be visible in the app\'s current day view; otherwise switch the app to that day first. '
      + 'Use todo_app_query to find ids. When the app cannot be reached, the completion is written to the database only, and the result says it did not sync.',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Task ids to complete, as returned by todo_app_query.',
        },
        title: {
          type: 'string',
          description: 'Task text to complete: exact match first, then a substring match.',
        },
        titles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Several task texts to complete in one call.',
        },
        date: {
          type: 'string',
          description: 'Restrict title matches to this day: YYYY-MM-DD, today, tomorrow, or none. Defaults to any day.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          completedCount: { type: 'integer' },
          items: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['completedCount', 'items', 'warnings'],
        additionalProperties: false,
      },
      render(_args, value) {
        const lines = value.completedCount === 0
          ? ['No matching unfinished task to complete.']
          : [
            `Completed ${value.completedCount} task(s) in Todo清单:`,
            ...value.items.map((item) => `- ${item}`),
          ]
        for (const warning of value.warnings) lines.push(`Note: ${warning}`)
        return toolText(lines)
      },
    },
    async execute(args) {
      const input = args ?? {}
      const ensured = await ensureAppStore(options)
      if (ensured.usable) {
        try {
          const value = await completeTasksViaApp(options, input)
          if (ensured.note) value.warnings.push(ensured.note)
          return value
        } catch (error) {
          const value = completeTasksDirect(options, input)
          value.warnings.push(`通过应用完成失败，已改为直写数据库：${error.message}`)
          if (ensured.note) value.warnings.push(ensured.note)
          return withUiRefresh(options, value)
        }
      }
      const value = completeTasksDirect(options, input)
      if (ensured.note) value.warnings.push(ensured.note)
      return withUiRefresh(options, value)
    },
  }
}
