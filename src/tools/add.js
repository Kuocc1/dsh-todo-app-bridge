import { toolText, withUiRefresh } from './shared.js'
import { ensureAppStore, addTasksViaApp } from '../app-store.js'
import { addTasks } from '../tasks.js'

export function createAddTool(options) {
  return {
    name: 'todo_app_add',
    description:
      'Add planned tasks to the Todo清单 (todo-list) app installed on this computer. '
      + 'When the app is running with its debugging port, tasks are created through the app itself, so they show up and sync immediately; otherwise they are written into its database and sync on the app\'s next start. '
      + 'If the app is closed, it is started automatically with the debugging port first (config autoLaunch: false disables this). '
      + 'Tasks can carry a reminder time that the app rings at. '
      + 'Use todo_app_lists for list names and todo_app_query to check what already exists.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'Tasks to add, in display order.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Task text shown in the list.' },
              note: { type: 'string', description: 'Optional description shown under the task.' },
              dueDate: {
                type: 'string',
                description: 'YYYY-MM-DD, today, tomorrow, or none for no date. Omit to use the call\'s date.',
              },
              remindAt: {
                type: 'string',
                description: 'Reminder time for this task: HH:mm on its date, or YYYY-MM-DD HH:mm. Omit for no reminder.',
              },
              list: { type: 'string', description: 'List name or numeric list id. Omit to use the call\'s list.' },
            },
            required: ['title'],
            additionalProperties: false,
          },
        },
        date: {
          type: 'string',
          description: 'Default day for tasks without dueDate: YYYY-MM-DD, today, tomorrow, or none. Defaults to today.',
        },
        remindAt: {
          type: 'string',
          description: 'Default reminder time for tasks without their own: HH:mm on the task date, or YYYY-MM-DD HH:mm.',
        },
        list: { type: 'string', description: 'Default list name or id for tasks without their own list. Defaults to 无清单.' },
        addToTop: {
          type: 'boolean',
          description: 'Place new tasks at the top of their day (default true) instead of the bottom.',
        },
        allowDuplicates: {
          type: 'boolean',
          description: 'Add tasks even when the same text already exists on the same day. Default false.',
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          addedCount: { type: 'integer' },
          skippedCount: { type: 'integer' },
          date: { type: 'string' },
          items: { type: 'array', items: { type: 'string' } },
          skippedTitles: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['addedCount', 'skippedCount', 'date', 'items', 'skippedTitles', 'warnings'],
        additionalProperties: false,
      },
      render(_args, value) {
        const lines = []
        if (value.addedCount > 0) {
          lines.push(`Added ${value.addedCount} task(s) to Todo清单${value.date ? ` for ${value.date}` : ''}:`)
          for (const item of value.items) lines.push(`- ${item}`)
        } else {
          lines.push('Nothing was added.')
        }
        if (value.skippedCount > 0) {
          lines.push(`Skipped ${value.skippedCount} existing task(s): ${value.skippedTitles.join('; ')}`)
        }
        for (const warning of value.warnings) lines.push(`Note: ${warning}`)
        return toolText(lines)
      },
    },
    async execute(args) {
      const input = args ?? {}
      const ensured = await ensureAppStore(options)
      if (ensured.usable) {
        try {
          const value = await addTasksViaApp(options, input)
          if (ensured.note) value.warnings.push(ensured.note)
          return value
        } catch (error) {
          const value = addTasks(options, input)
          value.warnings.push(`通过应用写入失败，已改为直写数据库：${error.message}`)
          if (ensured.note) value.warnings.push(ensured.note)
          return withUiRefresh(options, value)
        }
      }
      const value = withUiRefresh(options, addTasks(options, input))
      if (ensured.note) value.warnings.push(ensured.note)
      return value
    },
  }
}
