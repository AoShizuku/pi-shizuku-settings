# pi-shizuku-settings

Shizuku 系列 pi 插件的统一设置面板。各插件自己声明有哪些设置项，`/shizuku` 集中浏览、搜索、修改。值仍写在各插件自己的配置文件里。

## 安装

```bash
pi install npm:@aoshizuku/pi-shizuku-settings                # 从 npm 安装
pi install git:github.com/AoShizuku/pi-shizuku-settings     # 或从 GitHub 安装
```

## 用法

| 命令 | 作用 |
| --- | --- |
| `/shizuku` | 打开面板：`↑↓` 选择，`enter` 进入插件，`/` 搜索设置，`←→` 改值，`d` 恢复默认，`r` 在需要时 reload，`esc` 返回/清空，`q` 关闭 |
| `/shizuku list` | 纯文本列出所有设置（非 TUI 模式下 `/shizuku` 也输出这个） |
| `/shizuku set <plugin> <id> <value>` | 改一个值，例如 `/shizuku set bettertui thinking.lines 2` |

## 给插件接入

1. 把本包的 `src/protocol.ts` 原样复制成插件的 `src/shizuku-settings.ts`。
2. 在插件入口调用 `exposeSettings(pi, provider)`：`items()` 返回当前值，`set()` 负责校验、写盘和生效。

协议和取舍见 [DESIGN.md](./DESIGN.md)。

## 开发

```bash
npm install
npm run typecheck
npm test
```

---

本插件属于 Shizuku 系列 pi 插件（[pi-shizuku](https://github.com/AoShizuku/pi-shizuku)）：共用的左栏、设计语言与跨插件约定见总仓库。贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。
