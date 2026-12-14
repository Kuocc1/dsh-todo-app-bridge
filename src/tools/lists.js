import { toolText } from './shared.js'
import { listCategories } from '../tasks.js'

export function createListsTool(options) {
  return {
    name: 'todo_app_lists',
    description:
      'List the named lists (清单) of the Todo清单 (todo-list) app on this computer, for choosing where todo_app_add should put tasks.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          lists: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                name: { type: 'string' },
                color: { type: 'string' },
              },
              required: ['id', 'name', 'color'],
              additionalProperties: false,
            },
          },
        },
        required: ['lists'],
        additionalProperties: false,
      },
      render(_args, value) {
        if (value.lists.length === 0) {
          return toolText(['No named lists found; tasks fall back to 无清单 (id 0).'])
        }
        return toolText([
          'Lists:',
          ...value.lists.map((entry) => `- ${entry.name || '(unnamed)'} · id ${entry.id}`),
        ])
      },
    },
    async execute() {
      return listCategories(options)
    },
  }
}
