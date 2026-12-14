import { refreshAppUi } from '../app-control.js'

export function toolText(lines) {
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Append the outcome of trying to refresh a running app window. */
export async function withUiRefresh(options, value) {
  const refresh = await refreshAppUi(options)
  if (refresh === 'debug-disabled') {
    value.warnings.push('插件配置的 debugPort 为 0，实时刷新已关闭；改动会在 Todo清单 下次启动时出现。')
  } else if (refresh === 'no-debug-port') {
    value.warnings.push(
      'Todo清单 正在运行，但这次是普通方式启动的，改动不会立即显示：用 todo_app_launch（restart: true）重新打开一次，之后就能实时刷新。',
    )
  } else if (refresh === 'failed') {
    value.warnings.push('已尝试刷新 Todo清单 界面但失败，界面可能仍是旧列表。')
  }
  return value
}
