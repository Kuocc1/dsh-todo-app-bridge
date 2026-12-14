import { toolText } from './shared.js'
import { closeApp } from '../app-control.js'

export function createCloseTool(options) {
  return {
    name: 'todo_app_close',
    description:
      'Close the Todo清单 (todo-list) app on this computer. Tries a normal window close first and forces the process only if it stays open. '
      + 'Reminders do not fire while the app is closed.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          closed: { type: 'boolean' },
          wasRunning: { type: 'boolean' },
          forced: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['closed', 'wasRunning', 'forced', 'message'],
        additionalProperties: false,
      },
      render(_args, value) {
        return toolText([value.message])
      },
    },
    async execute() {
      return closeApp(options)
    },
  }
}
