import { toolText } from './shared.js'
import { queryTasks } from '../tasks.js'

export function createQueryTool(options) {
  return {
    name: 'todo_app_query',
    description:
      'Read tasks from the Todo清单 (todo-list) app on this computer for one day, to check plans or avoid duplicates before adding tasks. '
      + 'Reads the app\'s local database directly and does not change it.',
    parameters: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: 'YYYY-MM-DD, today, tomorrow, or none for the no-date inbox. Defaults to today.',
        },
        list: { type: 'string', description: 'Optional list name or numeric id to restrict the result.' },
        includeCompleted: { type: 'boolean', description: 'Include completed tasks. Default false.' },
        limit: { type: 'integer', description: 'Maximum tasks to return, 1-200. Default 100.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          date: { type: 'string' },
          total: { type: 'integer' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                note: { type: 'string' },
                complete: { type: 'boolean' },
                listId: { type: 'integer' },
              },
              required: ['id', 'title', 'note', 'complete', 'listId'],
              additionalProperties: false,
            },
          },
        },
        required: ['date', 'total', 'items'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (value.total === 0) {
          return toolText([`No tasks${value.date ? ` on ${value.date}` : ' without a date'}.`])
        }
        const lines = [`${value.total} task(s)${value.date ? ` on ${value.date}` : ' without a date'}:`]
        for (const item of value.items) {
          lines.push(`- ${item.complete ? '[x]' : '[ ]'} ${item.title} · ${item.id}`)
        }
        return toolText(lines)
      },
    },
    async execute(args) {
      return queryTasks(options, args ?? {})
    },
  }
}
