# workspace-history-for-pi

[English](README.md) | **中文**

这个 pi 扩展用 `/diff`、`/undo` 和 `/redo` 查看、撤销或重做一轮里的文件变化，支持普通 Git 仓库和 Android `repo` 工作区。它比较这一轮开始和结束时的两张快照：知道文件变了，但不知道是 Agent、编辑器还是另一个 pi 进程改的。**别把它当作备份。**

## 先看一个例子：端口从 8080 改成 9090

假设你让 Agent 把 `server.conf` 里的端口改成 `9090`。输入 `/diff` 可以先看改了什么，不会改工作文件。要撤销时，**文件、对话、Git 是三件事**：

| 撤销方式 | 文件里的端口 | pi 对话 | Git 分支、提交、暂存区 |
|---|---|---|---|
| 仅文件 | 回到 `8080` | 保留那一轮 | 不变 |
| 仅对话 | 仍是 `9090` | 回到你提交提示词之前 | 不变 |
| 文件＋对话 | 回到 `8080` | 回到你提交提示词之前 | 不变 |

上表说的是操作成功后的结果。如果 Agent 改到 `9090` 后，你又手动改成了 `7777`，插件检查时会发现文件已不是它记下的版本，就不会用旧快照盖掉这次编辑。

含对话的撤销成功后，有输入框的客户端会把原提示词填回去，但**不会自动发送**。撤的是 pi 接下来看到的对话位置，不是替你向模型再发一条消息。

## 日常命令和默认行为

| 命令 | 怎么用 |
|---|---|
| `/diff [n]` | 看当前对话分支上，倒数第 `n` 个含文件变化的记录。省略 `n` 就看最近一个。 |
| `/undo` | 撤销当前对话分支上最近一轮符合条件的记录。无参数时，交互终端只列出可用选项；print / RPC 默认**仅文件**。 |
| `/redo` | 重做最近一次可重做的撤销；需要仍在对应的对话位置。提交新输入或手动切换对话分支会使旧 redo 失效。它不会重放 Git 动作。 |
| `/workspace-history status` | 看实际子仓、根文件白名单、存储位置、树联动和最近警告。 |
| `/workspace-history off`、`/workspace-history on` | 关闭或开启本项目的记录与恢复。关闭后仍可用 `/diff` 查旧记录；不会删除历史，也不会立即叫停另一个已运行会话的后台采集。 |
| `/workspace-history lang zh`、`/workspace-history lang en` | 按项目设置中文或英文。 |

如果 `/undo`、`/redo` 或 `/diff` 与别的扩展撞名，用 `/workspace-history undo`、`/workspace-history redo` 或 `/workspace-history diff` 来明确调用本扩展。**命令名不冲突，并不等于两个扩展不会同时动文件。**

项目要先在 pi 中设为可信，否则扩展不启动 Git，也不创建历史。它不会把快照塞进模型请求，不改系统提示，也不注册模型工具。**Git 回退默认关闭，但「仅文件」撤销照样会改磁盘上的文件。** 如果只想看，先用 `/diff`。

### 过渡期安全控制

安全默认值现在是 `mode: "observer"`、`untrackedFiles: "no"` 和 `shortCommands: false`：只记录和查看变化，不允许本扩展恢复文件、移动对话、执行 Git 或续做恢复日志。推荐的隐私保守配置已经是默认值：

```json
{
  "workspaceHistoryForPi": {
    "mode": "observer",
    "untrackedFiles": "no"
  }
}
```

`observer` 是写权限策略，不是 `enabled` 记录开关。采集、`/diff`、`/workspace-history status` 和文件级 `/undo --dry-run` 仍可使用。未完成 Journal 仍会显示警告，但 observer 不会续做它。`shortCommands: false` 时请使用 `/workspace-history ...` 形式；只有显式开启短命令才注册 `/undo`、`/redo` 和 `/diff`。

`/undo --dry-run` 或 `/undo --files-only --dry-run` 会执行完整的文件前置检查和 blob 校验，逐项列出创建、替换、删除及计划摘要。摘要只标识这次预览，不代表后续写入授权。当前不支持对话或 Git 组合 dry-run，真正执行时仍须重新校验。

`untrackedFiles: "no"` 会把未跟踪文件的内容排除在采集和恢复之外：撤销不会删除新建未跟踪文件，但也无法通过本扩展撤销它的创建。如果被排除文件在一轮开始前已经存在，后来又被加入 Git 索引，本轮会失败闭合，不会把它误判成轮前不存在。没有记录策略的旧历史显示为 `unknown`。

需要旧命令和旧撤销行为时，显式设置 `mode: "legacy"`、`untrackedFiles: "all"` 和 `shortCommands: true`。需要经过审查的仅文件写入时，改用 `mode: "restore"`：先运行 `/workspace-history undo --files-only --dry-run`，再运行 `/workspace-history undo --files-only --apply=<摘要>`；redo 同样分两步。摘要错误或过期会拒绝，执行前还会重新完整校验。当前 restore 模式有意不支持对话或 Git 组合写入；这些能力在事务协议升级前仅由 legacy 兼容模式提供。

### 什么时候能撤对话？

`/tree` 是 pi 自带的对话导航命令。本扩展不替换它。默认的 `treeRestore: false` 下，本扩展不会随 `/tree` 写文件，也不提供本扩展的对话撤销。

只有确定**这个工作区只由本扩展负责恢复文件**，才在工作区根的 `.pi/settings.json` 里给 `workspaceHistoryForPi` 设置 `treeRestore: true`。同一个开关同时打开「含对话的撤销」和「`/tree` 文件联动」，不是只打开其中一个。撤对话之前还要确认应该退到哪一轮。扩展会拒绝检测到的冲突，但找不到冲突不代表没有其他插件在写文件。

- 明确选择模式可用 `/undo --files-only`、`/undo --conv-only`、`/undo --with-conversation`。前者只动文件，后两者分别退对话、一起退文件和对话。
- 开启联动后，假设两轮先后把端口改成 `9090`、`9999`。用 `/tree` 回到第一轮结束处：在交互终端选择「文件＋对话」，端口也能退回 `9090`；一旦发现冲突，只能继续退对话或取消。非交互客户端触发树导航时不弹这张菜单，遇到冲突会跳过文件恢复并提示。无论哪种模式，`/tree` 联动都不会切 Git 分支。
- 如果导航取消，本扩展不写文件。如果对话已经移走，文件随后冲突或恢复失败，会提示只完成了一部分。

## Git 回退：回到 `main`，保留 `feature/x` 的提交

比如轮前在 `main` 的提交 **A**。Agent 新建并切到 `feature/x`，改了 5 个文件，提交为 **B**。普通「文件＋对话」不会切分支：文件可能恢复了，Git 仍在 `feature/x` 的 B，因此可能看到未提交改动。

如果选择「文件＋对话＋回退 Git 状态」，且**这一轮只涉及一个 Git 仓，能用普通切换还原轮前状态**，结果是：

- 当前分支切回 `main` 的 **A**，文件和暂存区（下次提交准备使用的内容）由正常切换恢复。
- `feature/x` 仍指向 **B**。**没有删分支、没有撤掉 B**。这次切换不进入 `/redo`，也会清掉旧的重做记录，避免把 B 的文件误写回 `main`。要继续 B 上的工作，先检查工作区，再自行切回 `feature/x`。
- 如果 `main` 已经前进到 **C**、`feature/x` 不再是 **B**，或者文件或暂存区有后来改动，就拒绝切换。不强制覆盖。如果对话已经退回、Git 随后失败，会明确提示只做完了一部分。

这个选项默认关闭。要使用它：

1. 在可信项目的 `.pi/settings.json` 中，把 `workspaceHistoryForPi` 下的 `treeRestore` 和 `gitActions` 都设为 `true`。仍然只开一个负责恢复的扩展。
2. 本轮记录了当前分支或提交的位置变化、新提交或暂存区变化，而且对话位置能核对时，菜单才会显示这个选项。**显示选项不等于保证能执行**，确认前后都还要检查实际状态。
3. 非交互终端模式要明确传 `/undo --git`，且客户端必须支持确认。

这个例子只切分支。**其他 Git 回退可能移动本地分支指向的提交或改暂存区**，执行前先看确认框里写的具体动作。

## 从哪里启动，决定记录哪里

- **普通 Git 仓库：** 当前目录或上层没有 `.repo/` 时，使用当前 Git 工作树。
- **Android `repo` 工作区：** 在根目录启动，按 `.repo/project.list` 查看清单内的子仓；从一个子仓里启动，只看它所在的仓。仓库套在仓库里时，用最内层那个。如果清单出错、被改动或有子仓不可用，扩展不会拿缺了一部分的范围去恢复。用 `/workspace-history status` 看原因，解决后再重新加载。
- **根目录散落的文件：** 即使从 repo 根目录启动，像 noddy 的 `build_f136.sh` 这样的根部脚本也不属于任何子仓。要记录它，在可信的工作区根目录的 `.pi/settings.json` 中点名：

```json
{
  "workspaceHistoryForPi": {
    "rootFiles": ["build_f136.sh"]
  }
}
```

这份白名单**只在从 repo 根启动时生效**，不对根文件运行 Git。只能填具体相对文件名，不接受目录、通配符、Git 元数据、状态目录、跨界路径或和子仓重叠的路径。后来移出白名单的文件，不能靠旧记录重新取得恢复权限。子仓内默认会记录未被 Git 忽略的未跟踪文件；被忽略的内容不在普通采集范围内。

## 记录开销和限制

首个工具可能要等轮前采集；轮末还要检查受影响的文件和 Git 索引。即使仓库是干净的，大索引也有检查成本。**一次 `git status` 的时间不等于完整一轮的采集时间。** 如果超出限制，或者读不出需要的文件或 Git 对象，这一轮可能没有可用的历史记录，不会把「读不到」当成「原来没有这个文件」。仅有残留的 `REBASE_HEAD` 不会产生可撤销轮次。

| 项目设置（`workspaceHistoryForPi`） | 默认值 | 限制什么 |
|---|---:|---|
| `maxFileBytes` | 16 MiB | 单个采集文件 |
| `maxTurnBytes` / `maxPathsPerTurn` | 64 MiB / 4096 | 一轮采集的字节数和路径数 |
| `turnTimeoutMs` | 60000 ms | 轮前与轮末采集合计，不含 Agent 执行任务的时间 |
| `gitTimeoutMs` / `maxGitOutputBytes` | 30000 ms / 16 MiB | 每条 Git 命令的时间和输出（stdout、stderr 合计） |
| `maxConcurrency` | 8 | 并发上限，可配置到 16 |
| `maxStoreBytes` | 512 MiB | 共用快照对象的大小 |
| `maxStateBytes` | 512 MiB | 整个状态目录的逻辑内容，包括配置、日志、Journal、救援副本和原子替换余量 |
| `retainSessions` | 3 | 历史会话保留策略；不能据此删除仍在用的会话 |

还可设置 `enabled`、`language`、`log`、`untrackedFiles`。`/diff` 有单独的预览上限，例如单文件前后合计 1 MiB、列表最多 256 个路径、补丁最多 256 KiB / 4000 行。**预览省略不代表快照丢了。**

## 历史放在哪；中断了怎么办

历史放在**工作区根目录**，不写进 pi 的全局配置目录。首次创建时，有 `.agents/` 就用 `.agents/state/workspace-history-for-pi/`，否则用 `.pi/agent/state/workspace-history-for-pi/`。已有目录会继续用；如果两个状态目录都存在，插件会拒绝自行选择。

状态可能含未提交的源码和其他敏感内容，不要共享或提交。会删除 Git 忽略文件的清理操作也可能删掉状态。用支持 Node 内置 SQLite 文件锁的本地文件系统；在 在 POSIX 上，扩展会拒绝不安全的共享可写上级目录，不会擅自改那些目录的权限。历史和动作日志另有上限，旧版救援副本和文件系统开销不算在 `maxStoreBytes` 内，但会算入 `maxStateBytes`；少量固定记账开销以及文件系统块/inode 开销除外。失败写入可能保守高估用量，离线 GC 会重新校准。物理剩余空间检查仍独立执行。已接纳的 Journal 进度和租约关闭等管理写入可以暂时超过逻辑配额，以便安全结束；后续普通写入会被拒绝。

**恢复不是「要么全成，要么全退」。** 插件先校验，再逐个替换文件、记录进度。`restore` 模式的仅文件写入使用 Journal v3，并固定写入前内容作为救援引用；失败时尝试逆序补偿已执行前缀，但只有文件仍精确匹配本事务目标才会写回。第三方编辑会立即停止补偿，并保留 `compensating` Journal 供显式恢复。legacy 仍使用 v2 只向前续做的行为。第三个文件写入时磁盘满了，前两个可能已经恢复，补偿本身也可能失败。锁能协调配合的 pi 进程，但不能阻止编辑器保存。如果不能容忍并发保存被覆盖，只用 `/diff` 查看，或在独立工作树里做恢复。可选隔离后端仍处于设计门槛阶段，见 `docs/worktree-backend.md`。

| 看到的日志 | 该怎么办 |
|---|---|
| `restore-journal.json` | 这是文件恢复进度。核对现场后，在原会话运行 `/workspace-history recover` **继续未做完的步骤**，不是把已做的回滚。其他会话有未完成的文件恢复时，新恢复会被拒绝。任何显式完成的恢复都会使 redo 条目失效，而不是猜测并重建不确定的撤销/重做意图。 |
| `git-intent.json` | Git 回退可能只做了一部分，也可能阻止后续写入、清理或启动。保留日志，先人工核对分支、提交、暂存区和文件；`recover` 不清除或重放这份日志。 |

**旧版升级：** 先关闭旧会话、备份状态，新版用会话租约标记谁还在使用历史；不要让不支持这种标记的旧版跟新版同时写同一个状态目录。没有可靠轮次关联的旧记录只供 `/diff` 预览，不允许自动撤销或重做，包括仅文件模式。

**离线维护：** 关闭所有 pi 会话后，在源码目录运行 `node scripts/maintenance.ts`，再加下列参数。不要为了让报错消失直接删除日志或租约。

| 参数 | 用途 |
|---|---|
| `gc ROOT` | 回收无引用的内容对象；会话活跃、状态不清楚或损坏时拒绝。 |
| `inspect-tail ROOT SESSION_ID` | 检查历史尾部是否损坏，返回记录数和摘要，不打印提示词和文件内容。 |
| `repair-tail ROOT SESSION_ID DIGEST` | 核对摘要后修复坏尾行，先保留原文件。 |
| `release-crashed-lease ROOT SESSION_ID` | 确认旧进程已退出后处理遗留标记，不能抢走活锁。 |
| `resume-prune ROOT` | 处理先前中断的会话清理。 |

这里的 `ROOT` 是工作区的绝对路径。

## 先试用，不必安装

需要 Git 和 Node ≥ 22.19。真实宿主验收使用 pi 1.8.0，不代表所有其他 pi 版本都通过验收。用可丢弃的仓库和临时 pi 配置，避免影响日常环境：

```sh
cd /path/to/disposable-workspace
trial_agent_dir=$(mktemp -d)
PI_CODING_AGENT_DIR="$trial_agent_dir" pi --no-extensions -e /absolute/path/to/workspace-history-for-pi/extensions/index.ts
```

只授信准备试用的项目。审核并试用通过后，可用 `pi install /absolute/path/to/workspace-history-for-pi` 从本地安装，或用 `pi install git:github.com/Tanze520/workspace-history-for-pi` 从 GitHub 安装。

## 开发与验收

在扩展源码目录运行：

```sh
npm install
npm test
npm run typecheck
PI_TEST_HOST_ROOT=/path/to/pi-coding-agent npm run verify:release
node scripts/probe.ts /path/to/workspace
```

`verify:release` 是 POSIX 参考发布门槛。它检查真实 pi 1.8.0 SDK 下的对话位置和文件内容、实际终端列宽、双进程互斥，以及临时目录中的磁盘故障恢复。类型检查失败、任何测试跳过或关键用例缺失，都不算通过。不要在日常仓库演练故障恢复。
