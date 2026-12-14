import { createAddTool } from './add.js'
import { createCloseTool } from './close.js'
import { createCompleteTool } from './complete.js'
import { createDeleteTool } from './delete.js'
import { createLaunchTool } from './launch.js'
import { createListsTool } from './lists.js'
import { createQueryTool } from './query.js'
import { createShortcutTool } from './shortcuts.js'
import { createSyncTool } from './sync.js'

/**
 * Build every tool this plugin registers, in registration order.
 * Each factory closes over the resolved plugin options.
 */
export function createTools(options) {
  return [
    createAddTool(options),
    createQueryTool(options),
    createListsTool(options),
    createDeleteTool(options),
    createCompleteTool(options),
    createSyncTool(options),
    createLaunchTool(options),
    createShortcutTool(options),
    createCloseTool(options),
  ]
}
