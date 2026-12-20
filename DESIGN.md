# pi-shizuku-settings 设计

## 1. 问题

Shizuku 系列的 pi 插件越来越多，配置散在四种形态里：

| 形态 | 插件（接入前） | 毛病 |
| --- | --- | --- |
| agentDir 下的 JSON，命令能改 | `pi-bettertui`（`/bettertui` 十几个子命令） | 子命令语法要背 |
| agentDir 下的 JSON，只能手编 | `pi-subagent`、`pi-background-shell` | 写错了不知道，也看不到当前值 |
| 环境变量 | `pi-autotitle`、`pi-ask-user`、`pi-dsweb`、`pi-memory` | 运行中改不了，看不到生效值 |
| 只在内存里的开关 | `/hud`、`/editor`、`/autotitle on\|off` | 重启就丢 |

pi 的扩展 API 没有往内建 `/settings` 注入条目的口子（只有 `registerCommand` / `registerShortcut` / `registerFlag` 等），所以需要一个自己的宿主。

## 2. 方案取舍

### 2.1 谁持有 schema

- **中心化**：shizuku 写死每个插件有哪些设置。插件一改配置，shizuku 就得跟着改，两边版本必然错开。
- **贡献式（采用）**：插件自己声明设置项，shizuku 只负责收集和渲染。思路同 VS Code 的 `contributes.configuration`、Obsidian 的插件设置页。

### 2.2 谁持有存储

- **统一大文件**：所有插件读同一个 `shizuku-settings.json` 的各自分段。每个插件的读取逻辑都要改，还要迁移旧文件；而且装不装 shizuku 会影响插件行为。
- **各管各的（采用）**：插件继续用自己的文件（`better-tui.json`、`pi-subagent.json` …），校验、写盘、生效都留在插件里。shizuku 不碰任何文件，卸掉它，所有配置照旧生效。

### 2.3 插件和面板怎么通信

插件是各自独立的包，不能互相依赖。仓库里已有 `pi.events` 的先例（`pi-hud` ⇄ `pi-background-shell` / `pi-subagent`），这里沿用。

pi 的事件总线基于 Node `EventEmitter`，`emit()` 同步调用监听器。所以面板可以直接发一个带 `register` 回调的请求，`emit()` 返回时所有插件都已经把 provider 交上来了，不需要 announce/request 两步握手，也不怕加载顺序。provider 是活对象：面板每次渲染都调 `items()`，改值调 `set()`，不传 JSON 快照，也就不存在快照过期的问题。

## 3. 协议（版本 1）

规范副本在 `src/protocol.ts`，各插件**逐字节复制**为 `src/shizuku-settings.ts`。和 `design_style.md` 里绘制函数的做法一样，每个插件各抄一份，不建共享包。改协议时先改这里，再复制过去。

```ts
pi.events.emit("shizuku-settings:collect", { protocol: 1, register(provider) {} })

interface SettingsProvider {
  id: string; title: string; description?: string; file?: string;
  items(): SettingItem[];                       // 每次渲染都读
  set(id, value): SetResult | Promise<SetResult>; // 校验 + 写盘 + 生效；重置 = 传 default
}
```

设置项分六种：`bool`、`enum`、`int`（min / max / step）、`text`、`info`（只读）、`command`（跳去别的面板）。公共字段：

- `applies`：`live` / `reload` / `new-session` / `restart`，表示改完什么时候生效
- `locked`：值由环境变量决定时，写上变量名，面板据此显示为只读

插件端用 `exposeSettings(pi, provider)` 订阅请求，`session_shutdown` 时自动退订。pi 在 `/reload`、`/new`、resume 时都会重建扩展运行时，新的运行时会重新订阅，所以面板永远拿不到过期的 provider。

## 4. 面板

`/shizuku` 打开底部面板，按 `design_style.md` §4 做：

```text
─ Settings ─────────────────────────── 13 plugins · 3 changed ─

▎ pi-bettertui   Transcript layout…                  2 changed
  pi-hud         Status bar under the editor          1 setting

  Compact tool rows, read-only grouping and the thinking window.
  11 settings · ~/.pi/agent/better-tui.json

↑↓ select · enter open · / search · esc close
```

- **第一层**列插件；按 `/`（静默兼容 `、`）跨所有插件搜索设置项，`enter` 锁定过滤词并退回命令态，搜索结果可以就地修改或按 `d` 恢复默认。
- **第二层**列一个插件的设置项，同样支持 `/` 在当前插件内过滤。`‹ value ›` 用 `←→` 切换；`int` / `text` 按 `enter` 进编辑行；`d`（亦兼容 `del`）恢复默认值。
- 和默认值不同的项标 `• changed`；被环境变量锁定的项标 `locked`，说明区写 `set by PI_XXX`。
- 改了 `applies: reload` 的项以后，顶边右侧常驻 `/reload to apply`，提示行出现 `r reload`。
- `esc` 依次清空过滤词、返回上一层、关闭面板；命令态按 `q` 直接关闭。
- `command` 项按 `enter`：关闭面板，把命令（如 `/provider`）填进输入框，由用户回车执行。扩展不能直接调用别的扩展注册的命令。
- 非 TUI 模式下，`/shizuku` 和 `/shizuku list` 输出纯文本清单；`/shizuku set <plugin> <id> <value>` 改单个值，`plugin` 可以省掉 `pi-` 前缀。

## 5. 结论

1. 采用贡献式 schema、各插件自管存储：shizuku 只是一个面板，不持有任何配置。
2. 通信走 `pi.events` 同步收集，provider 是活对象，渲染时现读。
3. 协议文件逐字节复制进各插件，有版本号；版本不符的 provider 会被忽略。
4. 只暴露插件已有的配置。复杂结构（如 subagent 的 `types` 覆盖表）显示为 `info` 并指向文件，不做表单。
5. 运行时开关一律落盘：接入面板以后，面板显示的值必须等于重启后的值。
6. 环境变量优先于文件，被环境变量决定的项在面板里只读，并写明是哪个变量。
7. 密钥不进面板，只显示「已配置 / 未配置」。
