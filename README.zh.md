# workspace-history-for-pi

[English](README.md) | **中文**

[pi](https://pi.dev) 扩展：在 **repo / git 工作区的任意目录**启动 pi，可用 `/undo`、`/redo`、`/diff` 处理 agent 轮次中观察到的工作区变化。
按子项目记录"每轮改了哪些文件的前后内容"，不做整树快照，所以：

- 并行检查各项目中 Git 报告的候选路径，不对整个工作区计算哈希
- 对 `repo` 布局（`.git` 是指向 `.repo/projects/*.git` 的软链）原生支持；纯 git 项目同样支持
- **不添加模型工具、不把历史注入模型上下文**：斜杠命令和生命周期钩子使用本地历史及自定义会话条目
- 文件恢复会写入工作树；只有显式选择 `/undo` 的 Git 回退模式才执行 **Git 写命令**

## 命令

| 命令 | 作用 |
|---|---|
| `/undo [--files-only\|--conv-only] [--git]` | 撤销当前分支最近一个可撤销且有变化的轮次。TUI 下能撤销对话时可选**文件 + 对话 / 仅对话 / 仅文件**，否则仅能撤销文件；能撤销对话、`gitActions` 已开启且该轮记录了 Git 变化时，额外提供 **[4] 文件 + 对话 + 回退 Git 状态**。参数仅在非 TUI 下用于选模式。 |
| `/redo` | 重做上一次撤销（沿用当时的模式；不重做 git 动作） |
| `/diff [n]` | 查看当前分支倒数第 n 个**有文件变化**的轮次（默认 1）：先列文件和 +/- 行数，TUI 下可进入滚动补丁查看器（`↑↓`/`j k` 滚动，`Space`/`b` 翻页，`Esc`/`q` 关闭）。 |
| `/workspace-history on\|off\|lang zh\|en\|status` | **本项目**开关与语言（无参 = status）。`off` 停止新记录、取消未结算观察并禁用 `/undo` `/redo` 与 `/tree` 文件联动，`/diff` 仍可看历史；`lang zh\|en`（别名 `language`）立即切换界面语言 |
| `/workspace-history recover` | 功能开启时，续做当前会话中断的**文件恢复**。预检剩余操作；遇到冲突即停止，并保留 journal。 |
| `/tree`（pi 内置，本扩展增强） | 导航对话时同步恢复文件。有变化才询问：文件 + 对话 / 仅对话 / 取消；脏冲突降级为仅对话。不执行 git 动作 |

`/undo` 的参数与 `/workspace-history` 的子命令（`on`、`off`、`status`、`recover`、`lang zh`、`lang en`、`language zh`、`language en`）支持 Tab 补全。

非 TUI 下，`/undo` 默认恢复文件和对话（不可撤销对话时仅恢复文件）。`--files-only` 或 `--conv-only` 可选模式；满足条件时，默认组合模式可用 `--git` 显式启用 Git 回退。`/tree` 自动同步文件，遇冲突时跳过。`/diff` 会列出文件；支持扩展 UI 的 RPC 客户端可选文件并通过通知接收补丁。

底栏状态：`⟲ wh:<当前分支轮数>`、`⟲ wh:3 ⚠git`（最近一轮含 git 变化）、`⟲ wh:off`。

## 作用域与存储

- 向上找到 `.repo/project.list` 时：在清单内子项目中启动则选包含当前目录的最深子项目；不在任何子项目内则覆盖全部有效项目。找不到清单时使用当前 Git 工作树。没有可用项目时，`/workspace-history status` 会报告原因。
- 状态路径从工作区根目录（`repo` 根目录或 Git 工作树根目录）拼接：有 `.agents/` 时用 `.agents/state/workspace-history-for-pi/`，否则用 `<CONFIG_DIR_NAME>/agent/state/workspace-history-for-pi/`（`CONFIG_DIR_NAME` 通常是 `.pi`）。设置不能覆盖 `stateDir`，已有目录软链接仍会生效。
- 扩展会尝试在状态目录创建内容为 `*` 的 `.gitignore`，让普通 `git status` 不显示该目录内未被跟踪的状态文件。

```
<stateDir>/
├── .gitignore                 # *
├── config.json                # /workspace-history on|off|lang 写入（项目本地）
├── objects/<sha256[0:2]>/<sha256>   # 内容寻址：改过文件的前后内容、压缩的索引快照
├── sessions/<sessionId>/
│   ├── turns.jsonl            # 每轮记录（TurnRecord）
│   ├── restore-journal.json   # 文件恢复进行中时存在；重启只提示，需 recover 显式续做
│   ├── git-actions-journal.jsonl  # 已尝试的 Git 写命令及其结果
│   └── rescue/<时间>/<项目>/...    # 执行 git 动作前的救援副本（当前所有脏文件 + 索引列表）
└── logs/workspace-history.log # settings.log=true 时才写
```

项目受信任时，读取 `<CONFIG_DIR_NAME>/settings.json` 中的 `workspaceHistoryForPi`：`enabled`（true）、`gitActions`（true）、`untrackedFiles`（默认 `all`，也可用 `normal`）、`gitTimeoutMs`（30000）、`retainSessions`（3）、`maxConcurrency`（8）、`log`（false）、`language`（`zh` 或 `en`）。
开关优先级：`config.json`（命令写入） > 受信任的项目设置 > 默认开启。
启动时按 `retainSessions` 清理较早的会话目录，保留仍有待恢复 journal 的会话；此设置不会清理共享 blob。

## 语言（中文 / English）

- 界面文案支持中英文，`/workspace-history lang zh|en`（别名 `language`）**立即切换**，写入项目本地的 `config.json`，重启后保持
- 语言优先级：`config.json`（命令写入） > 受信任的项目设置 > 系统区域（`LC_ALL` / `LC_MESSAGES` / `LANG`；中文区域用中文，其余用英文） > 默认中文
- `/diff` 查看器按终端显示宽度折行与截断（CJK / 全角占 2 列）
- 命令描述在注册时确定；切换界面语言不会重新注册命令
- git 命令、文件路径、diff 内容本身不受语言影响

## 记录了什么

每轮开始时，在后台读取 Git 状态并保存已有脏路径的快照，同时记录 HEAD、本地分支指向、索引指纹和 stash 指针。起始观察未完成时，工具调用会等待。
轮次结算时，从轮前、轮后 Git 状态及 HEAD 变化涉及的路径中选取候选，比较内容哈希、文件类型和已知权限位。轮前内容优先用起始快照；没有快照时，HEAD 变更则查旧 HEAD 的树，否则查轮前索引的 stage 0。索引 blob 读不到的路径会被跳过。
提交候选是轮末 HEAD 可达、但轮前 HEAD 和轮前本地分支均不可达的提交。是否推送根据本地远程跟踪引用推断。记录还包括可确定的安全回退目标、合并提交数、索引变化及快照、进行中操作与 stash 标记。
观察成功且有变化的轮次写入 `turns.jsonl`；观察失败可能没有记录。会话中追加不含路径列表的 `wsfp:turn` 摘要条目，redo 状态使用单独的自定义条目。

## 安全边界

**只读观察**使用 `status`（禁用可选锁）、`ls-files`、`for-each-ref`、`diff`、`rev-list` 等 Git 查询命令。

**Git 写命令须显式启用**：TUI 下选择 `/undo` 的 **[4]**，非 TUI 下传 `/undo --git`。有 UI 时会逐项确认拟执行的操作，无 UI 时不弹确认。`src/git-actions.ts` 中仅有以下 Git 写命令：

| 项 | 触发条件 | 规划或执行时的检查 | 命令 |
|---|---|---|---|
| 撤销提交 | 本轮记录了新提交候选 | 安全的 `resetTarget` 必须是轮末提交的祖先；当前 HEAD 的引用和提交仍须与轮末一致；不处理合并提交；已推送或处于 detached HEAD 时有 UI 则二次确认 | `git reset --soft <resetTarget>` |
| 切回原分支 | 本轮 HEAD 引用变化 | 轮前提交须存在；原分支若仍存在，其 tip 必须与轮前提交一致；当前脏路径须属于本轮变化或轮前脏路径集 | `git checkout -f <ref\|sha>` |
| 恢复暂存区 | 索引有变化且有快照 | 预检轮末索引指纹；执行时按前序 Git 动作后的预期指纹复查，并核验恢复结果 | `git update-index -z --index-info` |

执行顺序：规划检查与可用的交互确认 → 如有脏文件则制作救援副本 → 撤销提交 → 切换分支 → 恢复本轮文件和轮前脏文件保护集 → 恢复并核验暂存区，按实际适用项执行。拒绝或失败会停止后续操作，但此前写入可能保留。已执行的 Git 命令及结果写入 `git-actions-journal.jsonl`。不会删除 `repo start` / `checkout -b` 创建的分支引用。

轮前已经脏、但本轮未修改的文件单独保存为保护集：普通 undo 不把它们算作本轮变化，完整 Git 回退时会在 checkout 后按快照恢复；轮后用户再次修改这些文件则会在任何 Git 写入前拒绝。

**文件恢复**（`src/restore.ts`）写工作树文件，不写 Git 元数据。可用临时文件 + rename 替换文件、恢复权限和软链接，或 unlink；不递归删除工作树目录。路径不得越出项目，不得含 `.git` 路径段或软链接祖先；预检及逐项执行前都会检查内容、类型和权限。

journal 只保存相对路径，不会自动续做。`/workspace-history recover` 重新绑定项目、检查剩余文件操作，并识别已写入但 journal 尚未更新的情况；不会接着执行 Git 回退、对话导航或 redo 更新。应先续做再发起其他文件恢复，否则新操作可能替换待处理的 journal。

## 文件地图（便于审核）

```
extensions/index.ts   入口，只做接线（CONFIG_DIR_NAME 来自 pi 公开导出）
src/controller.ts     hook + 命令协调；before_agent_start 建立观察，agent_settled/shutdown 等待结算
src/capture.ts        每轮前/后观察 → TurnRecord
src/restore.ts        计划、脏检查、文件恢复、恢复 journal
src/git-actions.ts    Git 回退计划与三条 Git 写命令
src/git.ts            Git 执行器和只读查询（child_process、Buffer、-z 解析）
src/workspace.ts      作用域解析（.repo/project.list、git toplevel）
src/config.ts         存储目录、开关、设置
src/store.ts          blob 库、turns.jsonl、journal、rescue、清理
src/diff.ts           /diff 统计与补丁
src/ui.ts             三选一 / [4] / confirm / 状态栏 / 查看器
src/i18n.ts           中英文案表 t()，语言检测与切换
src/types.ts util.ts logging.ts
tests/                node --test；含 context-guard、真实 Git 安全反例、生命周期竞态、RPC、SHA-256、journal 与 i18n
scripts/probe.ts      只读探测真实树：作用域、存储路径、耗时
```

测试：`npm test`；类型检查：`npm run typecheck`。
探测：`node scripts/probe.ts /path/to/workspace`。

## 已知边界

- 覆盖 Git 报告的路径及 HEAD 变化涉及的路径。未跟踪且被忽略的构建产物不记录；`untrackedFiles: normal` 可能漏记未跟踪目录中的文件。轮次中发生的并发修改无法与 agent 的写入区分。
- 未显式启用 Git 回退时，撤销不执行 Git 写命令，可能提示手动 Git 命令。
- `/tree` 导航不执行 git 动作（跨多轮重放 git 状态过于复杂），只恢复文件
- 轮次之间你自己改过同一文件 → `/undo` 拒绝（脏检查），不会覆盖你的改动
- 纯 git 项目的存储目录在 worktree 内（自隐），`git clean -fdx` 会删掉它；重要历史请自行备份
- 不保证非 UTF-8 文件名能正确处理。
- 回退提交需要安全的 `resetTarget`；不重放 stash 或进行中的 Git 操作状态。
- 与 `pi-undo-redo` / `pi-workspace-history` 同装会产生 `/undo:1` `/undo:2` 后缀，安装前建议移除

## 试用与安装（审核后）

需要 Git、Node.js ≥ 22.19 和 Pi（`@earendil-works/pi-coding-agent`）≥ 1.2.0。

```bash
# 不安装，只在本次运行中试用
pi -e /path/to/@workspace-history-src/extensions/index.ts
# 安装为本地包（写入 ~/.pi/agent/settings.json 的 packages）
pi install /path/to/@workspace-history-src
# 或直接从 GitHub 安装
pi install git:github.com/Tanze520/workspace-history-for-pi
```
