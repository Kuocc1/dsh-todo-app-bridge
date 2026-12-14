# Todo清单 桥接（dsh-todo-app-bridge）

把 DeepSeek Harness 里的规划直接写进本机的 **Todo清单**（`todo-list`）桌面应用。

## 它做什么

安装后给 Agent 增加九个工具：

| 工具 | 作用 |
|---|---|
| `todo_app_add` | 按日期、清单新增一个或多个任务 |
| `todo_app_query` | 读取某一天（或无日期收集箱）的任务，用于核对和去重 |
| `todo_app_lists` | 列出应用里的清单名称和 id |
| `todo_app_delete` | 软删除任务：指定 ids，或删除某一天的全部任务（需显式 `all: true`） |
| `todo_app_complete` | 把任务标记为已完成：给 ids 或标题（先精确匹配，再模糊匹配），可限定日期 |
| `todo_app_sync` | 检查并补推本地已改、还没上传到账号的改动（如删除后应用就退出导致未同步） |
| `todo_app_launch` | 用本机调试端口启动 Todo清单；可带 `closeAfterMinutes` / `closeAt` 在之后自动关闭 |
| `todo_app_close` | 关闭 Todo清单（先正常关闭，必要时强制结束） |
| `todo_app_shortcuts` | 给桌面/开始菜单快捷方式加上调试端口参数（`elevate: true` 可改系统目录，会弹一次 UAC） |

写入的是应用自己的数据文件 `%APPDATA%\todo-list\todos.db`，字段与应用"新建任务"时写的一致：

- 任务文本、备注、日期（`todo_time` / `day_start`）、清单（`standby_int1`）；
- `status = 'add'`、`version = 0`，因此会由应用自己的同步机制上传到账号（如果已登录）；
- 排序值落在当天列表顶部（与应用的"新事件默认排在顶部"一致）。

`todo_app_delete` 采用软删除（`deleted = 1`），任务会留在应用的**回收站**里可恢复。首次写入前
会把数据库做一次一致性快照（`VACUUM INTO`，包含 `-wal` 里尚未合并的数据）保存为
`todos.db.dsh-backup`（每 6 小时最多一次）。

## 完成任务的同步限制

写数据库能新增任务，但**改不了已有任务的同步状态**。实测（DB 直写 vs 界面点击）的结论：

- 应用的推送只认它自己产生的操作：点击复选框会立刻发出 `POST /todoList/syncPushData`
  （payload 里 `"complete":true`），而直接改库的行即使把 `version`、`status`、
  `meta.todosVersion` 都推进，应用也不会推送任何东西；
- 直写库的完成状态只在应用下次启动时被读到，云端与其它设备保持旧状态；
- 所以 `todo_app_complete` 走的是**界面点击**：通过调试端口找到那一行
  （`.todo-list-item[data-task-id]`）里的复选框并点击，完成、落库、推送都由应用自己做；
  随后插件用版本号核对是否真的推送成功，没推进就在结果里提示。

界面点击要求任务当前在应用显示的日期视图里。不在当前视图（比如别的日期）时，工具会报错并
提示先切到那一天；应用没开或没有调试端口时，工具退化为直写数据库，并在 `warnings` 里明确
写明"只改了本地、不会同步"。

## 同步核对与补推（todo_app_sync）

应用只有在服务端确认后才把行的 `status` 写成 `sync`，所以插件写完不只看内存里的版本号，
还会回到数据库文件核对：

- 新增 / 删除后，插件会等应用把改动落库，再检查对应行是不是已经 `status = 'sync'`
  （删除还要求 `deleted = 1`，新增要求 `deleted = 0`）。还没同步就自动让应用再同步一次；
  仍未成功会在工具的 `warnings` 里明确提示"只写进了本地、没有同步到账号"。
- 之所以要读数据库而不是只看应用内存：应用刚推进版本号就退出时，内存里看着已同步，
  但确认结果还没写进 `todos.db`，下次打开仍是 `status = 'delete'` 的待上传状态。
- 应用没有开着时，直写数据库的改动（新增 / 删除）会在结果里注明"尚未上传到账号"。
- `todo_app_launch` 打开应用（或确认应用已在运行）后，会顺带把数据库里遗留的待同步行
  （`status` 不是 `sync` 的 add / delete / update）交给应用同步。
- `todo_app_sync`：单独检查并补推这些遗留改动，返回补推前后待同步条数和剩余明细；
  应用没开时按 `autoLaunch` 自动带端口启动。任何写入的警告里提示"未同步"时，保持应用
  运行并联网后再调用它即可。

## 实时刷新

应用界面的任务列表是缓存，只对自己写库的操作做刷新。为了不用重启就能看到插件的改动，
插件通过 Chromium 调试端口让应用重新读取数据库：

- 用 `todo_app_launch` 打开的应用会带 `--remote-debugging-port`，之后每次新增/删除都会
  调用应用自己的 `todo/refreshViews`，界面立即更新；
- 应用**没有开着**时，`todo_app_add`、`todo_app_delete`、`todo_app_complete` 会先自动带
  调试端口启动它，再通过应用操作，因此改动立即出现在界面里并立刻同步（配置
  `autoLaunch: false` 可关掉这个行为）；
- `todo_app_shortcuts` 可以把桌面、开始菜单的快捷方式也改成带端口启动，这样平时双击
  图标打开就是实时模式；改动前会在快捷方式旁留下 `.dsh-backup` 备份；
- 如果应用是你自己双击启动的（没有端口），插件改完会给出提示：用
  `todo_app_launch`（`restart: true`）重开一次即可。

应用自身更新（安装新版）时可能重建快捷方式并丢掉参数，更新后重新运行一次
`todo_app_shortcuts` 即可。

插件**不会**给系统加开机自启项：应用什么时候开、什么时候关由 `todo_app_launch` 和
`todo_app_close` 决定，或者你自己双击图标。应用关闭期间不会发提醒，也不会同步。

## 打开与关闭

- `todo_app_launch`：打开应用（带调试端口）。额外参数：
  - `closeAfterMinutes`：多少分钟后自动关闭；
  - `closeAt`：在某个时刻关闭（`HH:mm` 或 `YYYY-MM-DD HH:mm`；已过去的时间按第二天算）。
- `todo_app_close`：立即关闭（先正常关闭，不退出再强制结束）。

自动关闭的计时器运行在 DSH 进程里：DSH 退出后计时器不再触发，应用会保持打开。

调试端口只绑定 `127.0.0.1`。它意味着同一台机器上的其他程序可以控制这个应用实例，
如果这不可接受，把 `debugPort` 设为 `0` 或不用 `todo_app_launch` 启动即可退回到
"重启后可见"的行为。

## 使用前提

- Todo清单 4.x（Electron 版）安装在 Windows 上，且当前用户至少打开过一次；
- 数据目录是默认的 `%APPDATA%\todo-list`（否则用配置项 `databasePath` 指定）。

## 限制

- 如果 Todo清单 是没有调试端口的普通实例，插件写入后不会立即刷新界面；用
  `todo_app_launch`（`restart: true`）重开一次，或改用带端口的快捷方式启动即可。
  自动启动只针对"应用完全没开"的情况，不会替你重启正在运行的实例。
- 应用关闭期间提醒不会响；`todo_app_add`、`todo_app_delete` 会自动启动它以完成写入和同步
  （`autoLaunch: false` 时改为直写数据库，并在结果里注明尚未上传，可用 `todo_app_sync` 补推）。
- 写入路径分两种：应用在运行且带调试端口时，插件调用应用自己的新增/删除动作，
  界面立即更新并立刻同步到服务器；应用没开（或没有端口，或 `autoLaunch: false`）时改为
  直写数据库，界面要等应用下次启动 / 刷新，结果里会注明"尚未上传到账号"。
- 走应用写入时插件会核对推送结果：以数据库行的 `status = 'sync'` 为准（新增还要求
  `deleted = 0`、删除要求 `deleted = 1`）。发现仍待同步会再让应用同步一次，仍未成功
  就在结果里明确提示，不会静默地当作已同步；事后可用 `todo_app_sync` 补推。
- 应用升级可能改变数据库结构。结构不匹配时工具会直接报错而不会乱写；此时需要更新插件。
- 多设备同步由应用自己完成：插件负责让应用把待同步的本地改动（`status` 为
  `add` / `update` / `delete`）推上去，其他设备何时看到取决于应用与服务器的同步节奏。

## 代码结构

| 层 | 文件 | 职责 |
|---|---|---|
| 入口 | `index.js` | 只做插件声明与工具注册（`name` / `inject` / `apply`） |
| 配置 | `src/config.js` | 常量与 `resolveOptions`（默认路径、端口、autoLaunch） |
| 时间 | `src/dates.js` | 本地日解析与格式化（`YYYY-MM-DD`、`HH:mm`、`today`/`tomorrow`） |
| 存储 | `src/db.js` | 打开数据库、校验 `todos` 表、`VACUUM INTO` 快照备份 |
| 清单 | `src/categories.js` | 从应用备份 `critical-state-backup.json` 读清单目录 |
| 任务域 | `src/tasks.js` | 直接读写 `todos` 表的增、删、查与去重/排序规则 |
| 进程 | `src/app-control.js` | 启动/关闭/检测应用进程，以及 CDP 连接与刷新 |
| 应用内操作 | `src/app-store.js` | 经应用窗口完成的新增/删除/完成，并核对推送结果 |
| 快捷方式 | `src/shortcuts.js` | 给桌面与开始菜单快捷方式加调试端口参数 |
| 工具层 | `src/tools/*.js` | 一个工具一个工厂：只写 schema、渲染与调用编排 |

分层规则：工具层不直接访问 SQLite；数据库直写只出现在 `tasks.js`；任何需要同步到账号的
操作必须经由 `app-store.js` 走应用自己的动作。

## 配置

在 profile 的 `cordis.patch.yml` 中该插件行下配置：

| 字段 | 默认 | 说明 |
|---|---|---|
| `databasePath` | `%APPDATA%\todo-list\todos.db` | 应用数据库路径 |
| `defaultCategoryId` | `0` | 未指定清单时的清单 id（`0` 即"无清单"） |
| `defaultWorkload` | `2` | 新任务"工作量"取值（2/3/5/9） |
| `appPath` | `D:\Todo清单\todo-list\Todo清单.exe` | 应用可执行文件路径 |
| `debugPort` | `9333` | 实时刷新使用的本机调试端口；设为 `0` 关闭实时刷新（写入改为应用下次启动时可见） |
| `autoLaunch` | `true` | 应用没开时，写入前自动带调试端口启动它，让改动即时可见并同步 |

## 卸载

在**插件**页停用或移除 `Todo清单 桥接`。已经写入应用的任务不会被删除。
