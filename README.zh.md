# workspace-history-for-pi

[English](README.md) | **中文**

[pi](https://pi.dev) 扩展：在 **repo / git 工作区的任意目录**启动 pi，都能对 agent 的每一轮改动做 `/undo`、`/redo`、`/diff`。
按子项目记录"每轮改了哪些文件的前后内容"，不做整树快照，所以：

- 14GB / 6 万文件的 repo 工作区，每轮开销约 **30ms**（并行 `git status`），只哈希本轮改动的文件
- 对 `repo` 布局（`.git` 是指向 `.repo/projects/*.git` 的软链）原生支持；纯 git 项目同样支持
- **不进入模型上下文**（只注册命令，记录用 `appendEntry` 的 custom entry）
- **唯一会写仓库的路径**是 `/undo` 的 [4]，逐项确认后执行，且只有三条写命令（见下）

## 命令

| 命令 | 作用 |
|---|---|
| `/undo [--files-only\|--conv-only] [--git]` | 撤销最近一轮有变化的 agent 操作。TUI 下弹选择：**文件 + 对话 / 仅对话 / 仅文件**；若该轮改过 HEAD / 提交 / 暂存区，再追加 **[4] 文件 + 对话 + 回退 git 状态** |
| `/redo` | 重做上一次撤销（沿用当时的模式；不重做 git 动作） |
| `/diff [n]` | 查看第 n 个（默认 1）agent 操作的文件差异：先列文件与 +/- 行数，TUI 下可选文件进入滚动查看器（`↑↓`/`j k` 滚动，`Space`/`b` 翻页，`Esc`/`q` 关闭） |
| `/workspace-history on\|off\|lang zh\|en\|status` | **本项目**开关与语言（无参 = status）。`off` 停止新记录、取消未结算观察并禁用 `/undo` `/redo` 与 `/tree` 文件联动，`/diff` 仍可看历史；`lang zh\|en`（别名 `language`）立即切换界面语言 |
| `/workspace-history recover` | 显式续做中断的文件恢复：重新绑定项目并预检全部剩余操作；冲突时保留 journal 和现场，不自动覆盖 |
| `/tree`（pi 内置，本扩展增强） | 导航对话时同步恢复文件。有变化才询问：文件 + 对话 / 仅对话 / 取消；脏冲突降级为仅对话。不执行 git 动作 |

`/undo` 的参数与 `/workspace-history` 的子命令（`on`、`off`、`status`、`recover`、`lang zh`、`lang en`、`language zh`、`language en`）支持 Tab 补全。

print / rpc：`/undo` 默认"文件 + 对话"，不带 `--git` 时**永不**执行 git 动作；`/tree` 导航自动跟随文件，脏冲突时跳过并提示。TUI 才使用滚动 diff 查看器；RPC 选择文件后通过通知输出文本补丁。

底栏状态：`⟲ wh:<当前分支轮数>`、`⟲ wh:3 ⚠git`（最近一轮含 git 变化）、`⟲ wh:off`。

## 作用域与存储

- 向上找到 `.repo/project.list` → repo 工作区：在**子项目内**启动只管该子项目；在**根目录**启动管全部子项目。没有 `.repo` → 当前 git 仓库。都不是 → 功能不可用（`/workspace-history status` 给出原因）
- 存储目录固定在**项目根目录**下：有 `.agents/` → `.agents/state/workspace-history-for-pi/`，否则 `.pi/agent/state/workspace-history-for-pi/`；不接受任意 `stateDir` 覆盖，避免状态写出项目
- 目录内自带 `.gitignore`（内容 `*`），项目自己的 `git status` 永远看不到它

```
<stateDir>/
├── .gitignore                 # *
├── config.json                # /workspace-history on|off|lang 写入（项目本地）
├── objects/<sha256[0:2]>/<sha256>   # 内容寻址：改过文件的前后内容、压缩的索引快照
├── sessions/<sessionId>/
│   ├── turns.jsonl            # 每轮记录（TurnRecord）
│   ├── restore-journal.json   # 文件恢复进行中时存在；重启只提示，需 recover 显式续做
│   ├── git-actions-journal.jsonl  # 每次写仓库动作的命令、预检、结果
│   └── rescue/<时间>/<项目>/...    # 执行 git 动作前的救援副本（当前所有脏文件 + 索引列表）
└── logs/workspace-history.log # settings.log=true 时才写
```

设置项（`.pi/settings.json` → `workspaceHistoryForPi`）：`enabled`、`gitActions`（默认 true）、`untrackedFiles`（`all`|`normal`）、`gitTimeoutMs`（30000）、`retainSessions`（3）、`maxConcurrency`（8）、`log`（false）、`language`（`zh`|`en`）。
开关优先级：`config.json`（命令写入） > `settings.json` > 默认开启。

## 语言（中文 / English）

- 界面文案支持中英文，`/workspace-history lang zh|en`（别名 `language`）**立即切换**，写入项目本地的 `config.json`，重启后保持
- 语言优先级：`config.json`（命令） > `.pi/settings.json` 的 `language` > 系统区域（`LC_ALL` / `LC_MESSAGES` / `LANG`，`zh_*` → 中文，其它 → 英文） > 默认中文
- `/diff` 查看器按终端显示宽度折行与截断（CJK / 全角占 2 列）
- 唯一不随运行时切换的是命令**描述**（`/help` 里的说明），它在扩展加载时确定；需要时 `/reload` 重新加载即可
- git 命令、文件路径、diff 内容本身不受语言影响

## 记录了什么

每轮开始（后台，与模型思考并行，只有第一次工具调用等它，通常几毫秒）：对作用域内每个仓库跑 `git status --porcelain=v1 -z`，把**开始时就脏**的文件内容存入 blob 库；记录 HEAD、索引指纹、stash 指针。
每轮结束：再 `status` 一次；候选 = 开始脏集 ∪ 结束脏集 ∪（HEAD 变化时 `diff --name-only <headBefore> <headAfter>`）；逐个比较内容哈希，只记有变化的。每个文件的 **before** 来源于：开始时的快照 → `headBefore:path` → 索引 blob（复制进 blob 库，不依赖源仓库 GC）→ 不存在。
另外记录标志：`headMoved`、实际 `createdCommitShas` 与安全 `resetTarget`、`commitsPushed`、`mergesInRange`、`stagingChanged`（附索引快照）、`inProgressAfter`（MERGE_HEAD 等）、`stashChanged`。提交摘要显示短哈希，不再把已有分支的提交误算为本轮创建。
记录持久化到 `turns.jsonl`，会话里只追加一个 `wsfp:turn` 锚点（id、三个 entry id、标志位，不含路径列表）。

## 安全边界

**只读**：对源仓库只执行 `status`（`-c core.optionalLocks=false`，不刷新 index）、`ls-files -s`、`rev-parse`、`cat-file`、`diff --name-only`、`rev-list`、`merge-base`、`ls-tree`、`diff --no-index`。

**唯一的写仓库路径**：`/undo` → [4]，对每一项 `ctx.ui.confirm` 显示**确切命令**后执行（`src/git-actions.ts`）：

| 项 | 触发条件 | 预检（任一失败则该项拒绝，不影响其它项） | 命令 |
|---|---|---|---|
| 撤销提交 | 本轮新建提交 | headBefore 是 headAfter 祖先；区间无 merge；headAfter 仍是当前 HEAD；已推送则二次确认 | `git reset --soft <headBefore>` |
| 切回原分支 | 本轮 HEAD 变化 | 轮前提交仍存在；当前脏文件都属于本轮待重写文件或轮前脏文件，否则拒绝并提示 `git stash` | `git checkout -f <ref\|sha>` |
| 恢复暂存区 | 本轮暂存区变化 | 当前索引指纹 == 轮末指纹（轮后你没暂存过） | `git update-index -z --index-info` |

执行顺序：全项目预检与确认 → 救援副本 → 撤销提交 → 切回原分支 → 恢复本轮文件与轮前脏文件保护集 → 恢复暂存区 → 核验。分支 tip、HEAD、脏文件和索引指纹在计划与执行阶段都会验证；任一失败或拒绝即停止后续文件、对话和 redo 提交，并明确提示可能存在的部分 Git 动作。每步写入 `git-actions-journal.jsonl`。`repo start` / `checkout -b` 新建的分支引用不会被删除。

轮前已经脏、但本轮未修改的文件单独保存为保护集：普通 undo 不把它们算作本轮变化，完整 Git 回退时会在 checkout 后按快照恢复；轮后用户再次修改这些文件则会在任何 Git 写入前拒绝。

**文件恢复**（`src/restore.ts`）永不写 `.git`：临时文件 + rename、恢复权限位、软链、`unlink`（绝不递归删目录）；路径必须位于项目内、不含 `.git` 且没有软链接祖先。内容、类型、权限在预检和每项执行前都检查，连续轮次也做链式校验。journal 只保存相对路径，重启不会自动续做；`/workspace-history recover` 重新绑定 scope、校验全部剩余步骤并兼容写入后未更新 journal 的崩溃点。

## 文件地图（便于审核）

```
extensions/index.ts   入口，只做接线（CONFIG_DIR_NAME 来自 pi 公开导出）
src/controller.ts     hook + 命令协调；before_agent_start 建立观察，agent_settled/shutdown 等待结算
src/capture.ts        每轮前/后观察 → TurnRecord
src/restore.ts        计划、脏检查、文件恢复、恢复 journal
src/git-actions.ts    ★ 唯一写仓库的模块（三条写命令）
src/git.ts            只读 git 封装（child_process，Buffer 安全，-z 解析）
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

测试：`npm test`；类型检查：`npm run typecheck`（Node ≥ 22.19；运行时代码无第三方依赖）。
探测：`node scripts/probe.ts /path/to/workspace`。

## 已知边界

- 覆盖 `git status` 看得见的改动：修改 / 新建 / 删除 / 重命名 / 权限位 / 软链，含 bash 与脚本产生的；**不含 `.gitignore` 忽略的构建产物**
- agent 通过 bash 切分支 / `repo start` / `reset` / `commit`：默认只恢复文件并提示可复制的 git 命令；[4] 才回退 git 状态
- `/tree` 导航不执行 git 动作（跨多轮重放 git 状态过于复杂），只恢复文件
- 轮次之间你自己改过同一文件 → `/undo` 拒绝（脏检查），不会覆盖你的改动
- 纯 git 项目的存储目录在 worktree 内（自隐），`git clean -fdx` 会删掉它；重要历史请自行备份
- 非 UTF-8 文件名不保证；pi < 1.2 不支持；命令描述在加载时按当时语言固定
- 自动 Git 回退只处理能够证明提交归属和安全 resetTarget 的历史；无法判断时拒绝执行并给出手动命令
- 与 `pi-undo-redo` / `pi-workspace-history` 同装会产生 `/undo:1` `/undo:2` 后缀，安装前建议移除

## 试用与安装（审核后）

```bash
# 不安装，只在本次运行中试用
pi -e /path/to/@workspace-history-src/extensions/index.ts
# 安装为本地包（写入 ~/.pi/agent/settings.json 的 packages）
pi install /path/to/@workspace-history-src
# 或直接从 GitHub 安装
pi install git:github.com/Tanze520/workspace-history-for-pi
```
