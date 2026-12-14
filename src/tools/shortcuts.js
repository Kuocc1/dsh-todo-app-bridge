import { toolText } from './shared.js'
import { syncShortcutPort } from '../shortcuts.js'

export function createShortcutTool(options) {
  return {
    name: 'todo_app_shortcuts',
    description:
      'Give the desktop and Start Menu shortcuts of Todo清单 a local debugging-port argument, so starting it from the icon also enables live UI refresh. '
      + 'Without apply it only reports the shortcuts it finds. A .dsh-backup copy is kept beside every edited shortcut. '
      + 'Set elevate to also update shortcuts in system folders, which shows one administrator (UAC) prompt.',
    parameters: {
      type: 'object',
      properties: {
        apply: {
          type: 'boolean',
          description: 'Change the shortcuts. Default false only reports them.',
        },
        elevate: {
          type: 'boolean',
          description: 'Ask for administrator approval (UAC) when a shortcut lives in a system folder such as the public desktop or the all-users Start Menu.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          applied: { type: 'boolean' },
          port: { type: 'integer' },
          count: { type: 'integer' },
          items: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['applied', 'port', 'count', 'items', 'warnings'],
        additionalProperties: false,
      },
      render(_args, value) {
        const lines = value.count === 0
          ? ['No Todo清单 shortcuts found.']
          : [
              `${value.applied ? 'Checked and updated' : 'Found'} ${value.count} shortcut(s) for port ${value.port}:`,
              ...value.items.map((item) => `- ${item}`),
            ]
        lines.push(...value.warnings.map((warning) => `Note: ${warning}`))
        return toolText(lines)
      },
    },
    async execute(args) {
      return syncShortcutPort(options, args ?? {})
    },
  }
}
