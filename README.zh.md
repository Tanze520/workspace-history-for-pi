# workspace-history-for-pi

[English](README.md) | **中文**

在 Pi 里按对话轮次查看、撤销和重做文件修改。支持普通 Git 仓库和 Android `repo` 多仓工作区。

- **先看再改**：用 [`/diff`](#diff) 看代码差异，用预检确认当前文件是否还能安全恢复。
- **只撤销需要的部分**：选一个文件、一个子仓或工具匹配的文件，也可以将文件和对话一起回退。
- **独立控制 Git**：普通文件恢复不改变分支、提交或暂存区。Git 回退默认关闭。

> [!IMPORTANT]
> 默认 `readonly` 会保存历史，但不允许本扩展执行恢复。它不限制 Agent 使用 `edit`、`write` 或 shell 修改文件。快照不能替代备份。

## 目录

- 上手：[1. 安装](#1-安装) · [2. 快速入门](#2-快速入门) · [3. 核心概念](#3-核心概念) · [4. 运行模式](#4-运行模式)
- 查阅：[5. 命令参考](#5-命令参考) · [6. 配置参考](#6-配置参考) · [7. Git 与 Android repo](#7-git-与-android-repo) · [8. 文件采集与安全保护](#8-文件采集与安全保护)
- 维护：[9. 历史存储与性能](#9-历史存储与性能) · [10. 恢复事务与异常处理](#10-恢复事务与异常处理) · [11. 常见问题](#11-常见问题) · [12. 开发与测试](#12-开发与测试)
- 相关文档：[变更日志](CHANGELOG.zh.md) · [升级迁移](CHANGELOG.zh.md#升级迁移) · [隔离工作树设计提案](docs/worktree-backend.zh.md)

## 1. 安装

需要 Pi、Git 和 Node.js ≥ 22.19。项目声明的 Pi SDK 依赖范围为 `>=1.2.0`；[发布检查](#12-开发与测试)针对 1.8.x，不代表所有版本都已验收。使用支持 SQLite 文件锁的本地文件系统；恢复还需要硬链接支持。

### 从 GitHub 或本地源码安装

在终端中二选一。安装前请先审查扩展代码。

```sh
pi install git:github.com/Tanze520/workspace-history-for-pi
```

已有本地源码时，指定包含 `package.json` 的目录：

```sh
pi install /absolute/path/to/workspace-history-for-pi
```

### 临时试用（不安装）

在可丢弃的 Git 仓库中运行以下 POSIX 命令。它为本次 Pi 进程指定临时配置目录，禁用自动发现的扩展，只显式加载本扩展。工作区历史仍保存在试用仓库内。

```sh
(
  set -e
  cd /path/to/disposable-workspace
  trial_agent_dir=$(mktemp -d)
  PI_CODING_AGENT_DIR="$trial_agent_dir" pi --no-extensions -e /absolute/path/to/workspace-history-for-pi/extensions/index.ts
)
```

### 验证安装

在目标工作区启动 Pi，已有会话可执行 `/reload`。只给你信任的项目授信，然后运行 `/workspace-history status`，核对模式和实际仓库范围。未授信时扩展不运行 Git，也不创建历史；授信后请 `/reload`。

> [!WARNING]
> 不要同时启用 `pi-undo-redo` 等也会恢复文件的扩展。即使命令名不同，两个扩展也可能同时响应对话导航。

## 2. 快速入门

安装后，用已配置好模型的 Pi 在临时 Git 仓库中试一次。以下命令创建并提交一个已跟踪的测试文件，不改当前工程：

```sh
(
  set -e
  demo_dir=$(mktemp -d)
  cd "$demo_dir"
  git init -q
  echo 'port=8080' > server.conf
  git add server.conf
  git -c user.name=Demo -c user.email=demo@example.invalid commit -qm "Initial port"
  pi
)
```

在刚打开的 Pi 交互终端中，信任这个测试仓库，然后按顺序操作：

| 步骤 | 输入 | 预期结果 |
| --- | --- | --- |
| 1 | `/workspace-history status` | 确认记录已开启，范围是测试仓库 |
| 2 | `/workspace-history settings` | 将模式改为 `direct` 并确认，退出设置页 |
| 3 | 请只把 `server.conf` 中的端口从 8080 改成 9090，不要提交。 | 等 Agent 完成本轮 |
| 4 | `/diff` | 看到 `8080 → 9090` |
| 5 | `/undo --files-only --dry-run` | 检查到一次文件替换，文件未变 |
| 6 | `/undo --files-only` | 文件回到 `8080`，对话保留 |
| 7 | `/diff --redo`，然后 `/redo` | 先看到重做方向，再恢复到 `9090` |

第 6、7 步之间不要发送新提示词或切换对话分支，否则重做会失效。若想每次写入前明确批准计划，改用 [review 两步操作](#undo)。

## 3. 核心概念

一轮从发送提示词开始，到 Agent 完成本次任务或停止时结束。扩展比较轮前与轮末的快照，不会把每次工具调用当成一个单独的撤销步骤。

```text
提示词 → 轮前快照 → Agent 调用工具 → 轮末快照 → 本轮历史
                                              ├─ /diff  查看
                                              ├─ /undo  撤销 → /redo 重做
                                              └─ /tree  对话导航（可选文件联动）
```

扩展不向模型请求插入快照，不改系统提示词，也不注册模型工具。文件历史可能包含人工保存或其他进程的写入。扩展根据证据将文件标记为**工具匹配、混合修改或来源未知**，详见[文件采集与安全保护](#8-文件采集与安全保护)。

### 文件、对话和 Git 互相独立

假设本轮把端口从 `8080` 改为 `9090`，并从提交 A 前进到 B。以下各行都从 B 开始，假设操作成功：

| 撤销范围 | 磁盘端口 | 当前对话位置 | Git HEAD |
| --- | ---: | --- | --- |
| 仅文件 | 8080 | 本轮结束 | B |
| 仅对话 | 9090 | 本轮提示词之前 | B |
| 文件 + 对话 | 8080 | 本轮提示词之前 | B |
| 文件 + 对话 + Git（同分支回退提交） | 8080 | 本轮提示词之前 | A |

普通文件撤销后，`git status` 可能显示未提交的改动，这是因为 HEAD 和暂存区没变。撤销对话只是移动当前位置，不删除历史；有输入框的客户端会回填原提示词，但不会自动发送。

## 4. 运行模式

模式决定扩展的权限，命令参数选择操作范围，执行前的检查决定能否安全写入。下表假设项目已受信任且记录已开启。

| 命令 | `readonly`（默认） | `review` | `direct` |
| --- | --- | --- | --- |
| [`/undo`](#undo) | 拒绝 | 仅文件，先预检再带摘要执行 | TUI 默认弹菜单，也可直接指定范围 |
| [`/redo`](#redo) | 拒绝 | 仅文件，需新的预检和摘要 | 重做上次实际撤销的范围 |
| [`/diff`](#diff) | 查看历史差异 | 查看历史差异 | 查看历史差异 |
| [`/tree`](#tree) | 仅导航对话 | 仅导航对话 | 默认仅导航，可开启文件联动 |
| `/undo --dry-run`、`/redo --dry-run` | 仅文件预检 | 预检并取得执行所需摘要 | 可选预检，无需摘要执行 |
| `/undo --git` | 拒绝 | 拒绝 | 需额外授权和交互确认 |
| [`/workspace-history recover`](#workspace-history-recover) | 拒绝续做 | 按已有日志继续 | 按已有日志继续 |

预检不移动对话、不回退 Git。**只有下一项是仅文件重做时**，`/redo --dry-run` 才能预检。`fileRestore: false` 会禁止文件写入、Git 回退、树联动和 `recover`。

### readonly：记录和查看

适合先观察 Agent 的修改。可以查看差异、检查冲突和生成文件计划，但拿到摘要也不能执行恢复。与关闭记录不同，后续轮次仍会采集。

### review：逐次批准文件恢复

适合重要工程或多人协作。必须先查看计划，再用相同范围和计划摘要批准；实际写入前会重新检查。即使打开相应配置，也不能撤销对话、联动 `/tree` 或回退 Git。文件事务使用支持失败补偿的 Journal v3。

### direct：按需选择恢复范围

适合频繁撤销和重做。无需复制摘要，仍会检查权限、当前文件和历史完整性，必要时要求确认。对话撤销、树联动和 Git 回退都需要额外配置。文件事务使用只能向前续做的 Journal v2。

### 切换模式

在 `/workspace-history settings` 中选择模式，当前会话立即生效。选择 `default` 是清除本地覆盖，不是第四种模式。优先级是**本地覆盖 → 工作区配置 → `readonly`**。旧名 `observer`、`restore`、`legacy` 分别对应 `readonly`、`review`、`direct`。

TUI 和 RPC 都按最终生效的模式确认权限：直接选择或清除覆盖后回落到 `direct`，都需再次确认。若菜单打开期间继承值改变，请重新选择。会话权限或项目范围与磁盘配置不一致时，扩展拒绝写入，请先 `/reload`。

## 5. 命令参考

**速查：** [`/diff`](#diff) · [`/undo`](#undo) · [`/redo`](#redo) · [`/tree`](#tree) · [设置](#workspace-history-settings) · [状态](#workspace-history-status) · [恢复中断事务](#workspace-history-recover)

`/undo`、`/redo`、`/diff` 是独立命令，没有 `/workspace-history undo` 等长名称。`/tree` 由 Pi 提供。以下示例在 Pi 中输入，不是在 shell 中执行。

### `/diff`

**查看一轮保存的前后快照，不是 `git diff`。** `/diff n` 从当前对话分支末尾倒数，只计有文件变化的轮次，跳过纯问答。关闭记录后仍可查看已有历史。

假设已跟踪的 `server.conf` 中的端口在 T1 从 `8080` 改为 `9090`，T2 又改为 `9999`。仅撤销 T2 的文件后，对话仍停在 T2，端口变回 `9090`：

| 命令 | 撤销前 | 仅文件撤销 T2 后 |
| --- | --- | --- |
| `/diff` 或 `/diff 1` | T2：`9090 → 9999` | 仍是 T2：`9090 → 9999` |
| `/diff 2` | T1：`8080 → 9090` | 仍是 T1：`8080 → 9090` |
| `/diff --undo` | 下一次仅文件撤销：`9999 → 9090` | 下一次仅文件撤销：`9090 → 8080` |
| `/diff --redo` | 没有可重做的文件 | 重做 T2：`9090 → 9999` |

`/diff --undo` 排除已撤销的路径；`/diff --redo` 只看下一项重做中的文件，纯对话重做没有文件差异。有界面的客户端可以选择文件查看补丁。终端用 ↑↓ 或 `j/k` 滚动，`Space/b` 翻页，`g/G` 跳到开头/结尾，`q`、`Esc` 或 `Enter` 关闭。

> [!TIP]
> **看差异不等于能恢复。** 若 T2 之后你手动把 `9999` 改为 `7777`，历史差异仍能查看，但预检会发现冲突。用 `/undo --files-only --dry-run` 核对磁盘和历史数据，查看计划创建、替换或删除的文件及前后状态。

### `/undo`

**直接选择范围（direct）**。显式参数优先于 `undoDefault`。请求的操作不可用时，不会改做另一种撤销。

| 命令 | 作用 | 对应的 `undoDefault` |
| --- | --- | --- |
| `/undo` | 交互终端（TUI）显示可用操作、查看差异或取消；其他客户端按仅文件处理 | `ask`（默认） |
| `/undo --files-only` | 只恢复文件，对话留在原处 | `files` |
| `/undo --conv-only` | 只退对话，不写文件 | `conversation` |
| `/undo --with-conversation` | 同时恢复文件和对话，不回退 Git | `both` |
| `/undo --git` | 文件 + 对话 + 另行确认的 [Git 回退](#git-回退) | 不能设为默认 |

- 对话撤销要求 `conversationRestore` 生效，当前对话正好停在目标轮次末尾，且没有已知冲突扩展。扩展 API 的自定义消息触发的轮次不能撤销对话。
- T1 修改文件，T2 只问答或刚发出问题就按 Esc：如果 Pi 已记录 T2 且确认没有文件变化，`/undo --conv-only` 只撤回 T2。允许对话撤销时，交互终端默认的 `ask` 菜单只提供“仅对话”和“取消”。若中断前已写入文件，扩展仍会结算 T2，按实际记录处理。
- **跨轮文件撤销需要单独确认。** 如果对话仍在 T2，而文件目标是 T1（包括已仅撤销 T2 文件的情况），请核对当前轮次和目标轮次。菜单默认取消；查看差异不会执行撤销。只有选择“确认撤销第 1 轮文件”并通过安全检查后才会写入，对话仍在 T2。
- `undoDefault: "files"`、`--files-only`、文件筛选和 `review` 摘要都不能替代跨轮确认。没有交互界面时拒绝跨轮写入，仍可用 `/diff --undo` 和 `/undo --files-only --dry-run` 检查目标。跨轮预检摘要绑定当前对话位置，切换轮次后请重新预检。
- 部分撤销或采集不完整的轮次不能同时撤销文件和对话。`direct` 不接受 `--apply`。

**审查后执行（review）**。以下两条命令分两次输入。先看清计划，再把 `<摘要>`（含尖括号）替换为本次预检输出的完整 64 位十六进制摘要：

```text
/undo --files-only --dry-run
/undo --files-only --apply=<摘要>
```

执行必须同时带 `--files-only` 和 `--apply`。计划变化、摘要错误或文件冲突时会拒绝写入；重新检查现场并预检，不要沿用旧摘要。

**选择性撤销**。下表是 `direct` 命令。`review` 先追加 `--dry-run`，执行时保留相同的选择参数。

| 范围 | 命令 |
| --- | --- |
| 单个文件 | `/undo --files-only --path=frameworks/base/main.c` |
| Android `repo` 的一个子仓 | `/undo --files-only --project=frameworks/base` |
| 只选工具匹配的文件 | `/undo --files-only --safe-only` |

例如在 `review` 下只撤销 `frameworks/base`，不改同轮的 `system/core`：

```text
/undo --files-only --project=frameworks/base --dry-run
/undo --files-only --project=frameworks/base --apply=<摘要>
```

路径相对工作区根目录，不含空白。`--path` 和 `--project` 二选一，可配合 `--safe-only`。只在目标轮次尚未撤销的文件中筛选；不匹配就停止，不向更早的轮次搜索。`--safe-only` 选择整个文件，不拆分同一文件中的人工修改。

### `/redo`

按撤销的相反顺序重做。只重放实际撤销的范围：仅文件、仅对话或两者。不会重新请求模型、执行历史工具或重放 Git 动作。

- `readonly` 拒绝实际重做。若下一项是仅文件重做，可预检。
- `review` 先运行 `/redo --files-only --dry-run`，核对后执行 `/redo --files-only --apply=<新摘要>`。不能复用撤销摘要。
- `direct` 运行 `/redo`，不看 `undoDefault`。显式指定的范围类型必须与撤销记录一致，例如仅文件撤销后不能用 `/redo --conv-only`。

只撤销了子集时，重做自动沿用该子集，**不要**再传 `--path`、`--project` 或 `--safe-only`。例如只撤销 `frameworks/base` 后，重做不会修改 `system/core`。

新提示词、成功的独立对话导航、完成 `recover` 或通过 Git 回退切换分支都会清空重做记录。查看差异和预检不会。仅移动对话不会把已撤销的文件标为已重做；重启后按会话最近的文件操作判断，不按旧对话节点猜测。

### `/tree`

Pi 的对话树允许跳转到指定节点，不等同于多次 `/undo`。`readonly` 和 `review` 下本扩展只让 Pi 移动对话，不同步文件。`direct` 下，两个开关分别控制**命令能否移动对话**和**导航能否改动文件**。

| `conversationRestore` | `treeRestore` | `/undo`、`/redo` 可移动对话 | `/tree` 可联动文件 |
| --- | --- | --- | --- |
| `false` | `false` | 否 | 否 |
| `true` | `false` | 是 | 否 |
| `false` | `true` | 否 | 是 |
| `true` | `true` | 是 | 是 |

上表假设 `direct`、`fileRestore: true` 且无冲突扩展。`treeRestore` 默认关闭；**未设置** `conversationRestore` 时继承 `treeRestore`，显式设为 `false` 则不继承。`/tree` 永远不会执行 Git 回退或切换 Git 分支。

回到端口示例，假设尚未撤销 T2，文件仍是 `9999`。用 `/tree` 选中 **T1 结束节点**。未开启联动时，对话回到 T1，文件仍是 `9999`。开启联动且有可验证的文件计划时，交互终端提供以下选择：

| 选择 | 对话位置 | 文件中的端口 |
| --- | --- | --- |
| 文件 + 对话（检查和恢复成功） | T1 | `9090` |
| 仅对话 | T1 | `9999` |
| 取消 | T2 | `9999` |

跨对话分支时，例如从 T3 到 T5，文件联动按以下顺序执行：

```text
T1 ─┬─ T2 ─ T3    当前分支
    └─ T4 ─ T5    目标分支

撤回 T3 → 撤回 T2 → 应用 T4 → 应用 T5
```

- 跨越历史缺口、单独撤销过文件的轮次或轮内工具节点时，联动可能被拒绝。发现文件冲突时，交互终端可以选择仅对话或取消。
- RPC 和 print 没有此选择菜单。若触发导航且已开启联动，授权和检查通过后自动同步，冲突时提示并跳过文件恢复。
- 导航取消时不写文件。若对话已移动而随后文件恢复失败，扩展会提示；对话和工作区可能暂时不一致。

### `/workspace-history settings`

在 TUI 用 `Tab` 切换页面、↑↓ 选择、`Enter` 编辑、`Esc` 返回。高级设置中用 `r` 清除本地覆盖、`Ctrl+U` 清空输入。记录开关、模式、语言立即生效；高级设置保存后执行 `/reload`。RPC 使用选择和输入框，print 只能查看。

### `/workspace-history status`

查看记录开关、实际模式、语言、未跟踪文件策略、树联动、仓库范围和根文件、状态目录、逻辑用量、分支记录数、警告及跳过的子仓。恢复前尤其要核对仓库范围。

状态栏：`⟲ wh:N` 表示当前分支有 N 轮变化，`⚠git` 表示最近一轮涉及 Git。`⟲ wh:readonly` 表示只读，`⟲ wh:off` 表示记录已关，`⟲ wh` 表示尚无变化记录。

### `/workspace-history recover`

先检查现场，在**原会话**中按文件事务日志继续。需要记录已开启、`fileRestore: true` 和 `review` 或 `direct`。它不是通用的“撤销上一步”，也不会修复 Git 操作。先看[恢复事务与异常处理](#10-恢复事务与异常处理)。

## 6. 配置参考

### 配置位置与生效时间

1. **本地覆盖**：设置页将值写到工作区状态目录的 `config.json`，优先级最高，不改共享的 `.pi/settings.json`。
2. **工作区配置**：在 Git 仓库根或 `repo` 根的 `.pi/settings.json` 中编辑 `workspaceHistoryForPi`，即使从子目录启动也使用该根目录。手动修改后执行 `/reload`。
3. **内置默认值**：未覆盖的项按下表生效。将示例合并进已有 JSON，不要覆盖其他 Pi 设置。

记录开关在工作区内跨会话生效。其他会话在采集、工具采样或发布历史时复查。请通过设置页切换：即使快速关闭再开启，旧轮次也不能继续发布。直接编辑配置不会生成新的记录版本。关闭不删除已有历史。

语言优先级为本地覆盖、工作区配置、系统区域（依次取 `LC_ALL`、`LC_MESSAGES`、`LANG`）、英文。中文区域中的 Hant、TW、HK、MO 对应繁体，其他中文区域对应简体。TUI 的语言项按简体 → 繁体 → 英文循环。

### 23 项配置速查

数字输入正整数。`Bytes` 用字节（1 MiB = 1048576 字节），`Ms` 用毫秒。工作区配置中超过上限的有效正整数会被限制到上限，设置页拒绝越界输入。路径列表用 JSON 数组，不填通配符。

#### 基础配置

| 配置项 | 类型 | 默认值 | 可选值或上限 | 作用 |
| --- | --- | --- | --- | --- |
| `enabled` | 布尔值 | `true` | `true`、`false` | 记录新轮次；关闭后不能执行恢复 |
| `mode` | 字符串 | `readonly` | `readonly`、`review`、`direct` | 扩展恢复权限，见[运行模式](#4-运行模式) |
| `language` | 字符串 | 自动 | `zh`、`zh-Hant`、`en` | 扩展界面语言 |
| `log` | 布尔值 | `false` | `true`、`false` | 写入 `logs/workspace-history.log`（最多 1 MiB） |

#### 文件与对话恢复

| 配置项 | 类型 | 默认值 | 可选值或上限 | 作用 |
| --- | --- | --- | --- | --- |
| `fileRestore` | 布尔值 | `true` | `true`、`false` | 允许文件恢复、Git 回退、树联动和 `recover`，仍受模式限制 |
| `conversationRestore` | 布尔值 | 继承 `treeRestore` | `true`、`false` | 允许命令移动对话位置 |
| `treeRestore` | 布尔值 | `false` | `true`、`false` | 允许文件跟随 Pi 对话树导航 |
| `undoDefault` | 字符串 | `ask` | `ask`、`files`、`conversation`、`both` | `direct` 下无参数 `/undo` 的行为 |
| `gitActions` | 布尔值 | `false` | `true`、`false` | 允许提出 Git 回退计划，仍需确认 |
| `protectUserChanges` | 布尔值 | `false` | `true`、`false` | 加强对混合修改和来源未知文件的保护 |

#### 采集范围

| 配置项 | 类型 | 默认值 | 可选值或上限 | 作用 |
| --- | --- | --- | --- | --- |
| `untrackedFiles` | 字符串 | `no` | `no`、`agent`、`normal`、`all` | [未跟踪文件策略](#未跟踪文件策略) |
| `projects` | 字符串数组 | `[]` | 精确子仓名 | 缩小 `repo` 启动范围；空数组不额外筛选 |
| `rootFiles` | 字符串数组 | `[]` | 精确文件路径 | 从 `repo` 根启动时额外采集的散文件 |

#### 性能与采集预算

| 配置项 | 类型 | 默认值 | 可选值或上限 | 作用 |
| --- | --- | --- | --- | --- |
| `maxConcurrency` | 正整数 | `8` | `16` | 并行采集和 Git 命令的并发上限，不限制仓库总数 |
| `maxFileBytes` | 正整数 | `16 MiB` | `128 MiB` | 单文件大小，含从 Git 读出的旧版本 |
| `maxTurnBytes` | 正整数 | `64 MiB` | `512 MiB` | 单轮读取和保留数据的总预算 |
| `maxPathsPerTurn` | 正整数 | `4096` | `100000` | 单轮涉及的路径数 |
| `turnTimeoutMs` | 正整数 | `60000` | `300000` | 轮前与轮末采集总时间，不含 Agent 执行时间 |
| `gitTimeoutMs` | 正整数 | `30000` | `300000` | 单条 Git 命令超时 |
| `maxGitOutputBytes` | 正整数 | `16 MiB` | `64 MiB` | 单条 Git 命令标准输出和错误输出合计 |

#### 空间配额与保留策略

| 配置项 | 类型 | 默认值 | 可选值或上限 | 作用 |
| --- | --- | --- | --- | --- |
| `maxStoreBytes` | 正整数 | `512 MiB` | `32 GiB` | 所有会话共用的快照对象总量 |
| `maxStateBytes` | 正整数 | `512 MiB` | `32 GiB` | 整个状态目录的逻辑用量 |
| `retainSessions` | 正整数 | `3` | 最大安全整数 | 保留的会话目录数（含当前），不删使用中的会话 |

### 配置示例

**只记录和查看**：下列三项均为默认值，无需专门创建配置文件。

```json
{
  "workspaceHistoryForPi": {
    "enabled": true,
    "mode": "readonly",
    "untrackedFiles": "no"
  }
}
```

**日常开发**：`/undo` 弹菜单，允许显式撤销对话，浏览 `/tree` 不改文件。

- 需要文件联动时，把 `treeRestore` 改为 `true`。
- 只允许撤销对话时，保留 `treeRestore: false`，把 `fileRestore` 设为 `false`、`undoDefault` 设为 `"conversation"`。

```json
{
  "workspaceHistoryForPi": {
    "mode": "direct",
    "undoDefault": "ask",
    "fileRestore": true,
    "conversationRestore": true,
    "treeRestore": false,
    "gitActions": false,
    "protectUserChanges": true,
    "untrackedFiles": "agent"
  }
}
```

**Android 多仓审查**：在 `repo` 根目录使用，仅采集两个指定的子仓和一个根文件。请换成清单中的实际子仓名；不需要根文件时删掉 `rootFiles`，需要全部启动范围时用 `"projects": []`。

```json
{
  "workspaceHistoryForPi": {
    "mode": "review",
    "protectUserChanges": true,
    "untrackedFiles": "agent",
    "projects": [
      "frameworks/base",
      "system/core"
    ],
    "rootFiles": [
      "build-all.sh"
    ]
  }
}
```

## 7. Git 与 Android repo

### 启动目录与子仓范围

| 从哪里启动 Pi | 默认采集范围 |
| --- | --- |
| 普通 Git 仓库中，向上找不到 `.repo/` | 当前 Git 工作树 |
| `repo` 根目录（含 `.repo/`） | `.repo/project.list` 列出的全部子仓 |
| 某个子仓内部 | 只采集该子仓；嵌套时取最内层 |
| `repo` 根目录之下，但不属于任何子仓 | 清单中的全部子仓；不启用 `rootFiles` |

- 项目清单忽略空行和以 `#` 开头的行。父仓不会重复采集已验证的独立嵌套子仓。
- `projects` 仅用于 `repo`，填写精确的相对项目路径。名单只能缩小范围。从子仓启动时，非空名单必须包含当前子仓；列出兄弟子仓不会把它们加入本次采集。
- 清单不可读、运行中被修改、项目名无效或子仓不可用时，不会悄悄用残缺的范围恢复。检查 `/workspace-history status`，修复原因后 `/reload`。

### 根目录散文件

`rootFiles` 只在**从 `repo` 根目录启动**时生效。默认不采集子仓之外的文件。要保护根目录下的 `build-all.sh` 或 `scripts/env.sh`，用[配置示例](#配置示例)中的白名单。

- 必须是相对根目录的具体文件名，不能是目录、通配符或越界路径。不得接触 `.git`、`.repo`、状态目录、嵌套 Git 工作树或任何子仓（包括已跳过的子仓）。无效路径会阻止初始化。
- 文件可以尚不存在；记录到新建后，撤销会删除它。从白名单移除后不能用旧记录恢复该路径。
- 这些文件不参与 Git 动作。差异、菜单和预检都使用工作区相对路径，不添加虚拟仓库前缀。

### Git 回退

> [!CAUTION]
> `/undo --git` 同时涉及文件、对话和 Git。执行前逐仓核对确认框中的命令。已推送的提交、分支切换和暂存区修改都可能影响后续协作。

需要 `direct`、`fileRestore: true`、生效的 `conversationRestore: true`、`gitActions: true` 和可核实的轮末位置。显式允许对话恢复时不必开启 `treeRestore`。本轮须有可处理的 Git 变化。RPC 需显式传 `--git` 且支持确认；print 不支持。

| 动作 | 可能执行的命令 | 关键条件与结果 |
| --- | --- | --- |
| 切回原分支 | `git checkout --no-overwrite-ignore --no-guess --no-recurse-submodules <分支> --` | 原分支仍指向轮前提交；若轮前为 detached HEAD，则以分离方式切回对应提交 |
| 同一分支撤销提交 | `git reset --soft <轮前提交>` | 提交区间不能含合并提交。先回退 HEAD，再按计划处理文件和暂存区。可能已推送或 HEAD 分离时需额外确认 |
| 恢复暂存区 | `git update-index -z --index-info` | 本轮暂存区改变，且 HEAD 移动或本轮无文件变化。在私有 `index.lock` 中构建、核对后替换 |

切分支或撤销提交要求实际工作区和暂存区干净，包括没有未跟踪文件。确认前后都会复查。回退禁用 Git 钩子，不强制切换，不执行 `stash`、`clean` 或 `reset --hard`。普通撤销显示的 Git 命令只是建议。

**例：保留新分支。** 轮前为 `main` 的 A，Agent 新建 `feature/x`，修改并提交为 B。若只涉及一个仓库，且普通切换能完整还原：

- `/undo --with-conversation` 不切分支，仍在 `feature/x` 的 B，工作区可能出现未提交修改。
- `/undo --git` 经确认可切回 `main` 的 A，保留 `feature/x` 和 B。切换会清空重做记录，避免把 B 的文件重放到 `main`。
- 若 `main` 已前进、`feature/x` 不再指向 B 或确认后现场改变，则拒绝切换。对话已回退而 Git 随后失败时，请按[异常处理](#10-恢复事务与异常处理)核查。

## 8. 文件采集与安全保护

扩展记录范围内已跟踪文件的修改、新建、删除、重命名和权限变化。软链接记录链接目标；二进制文件保存内容，但 `/diff` 不展示文本补丁。还会观察 HEAD、提交、暂存区、stash 以及合并或变基状态。**观察到 Git 变化不等于可以回退它。**

### 未跟踪文件策略

`untrackedFiles` 决定是否保存 Git 工作树中**未被忽略**的未跟踪文件内容，和 `mode` 无关。

| 值 | 保存哪些内容 | 如何发现变化 |
| --- | --- | --- |
| `no`（默认） | 不保存未跟踪文件的内容 | 比较具体路径和文件元数据；无法撤销未跟踪文件的新建 |
| `agent` | 额外保存 Pi `write` / `edit` 明确操作的目标 | 以首次工具调用前的状态为准；其他未跟踪文件仍只比较路径和元数据 |
| `normal` | 纳入可见的未跟踪文件，包括 shell 修改的文件 | 先请求 Git 的 `normal` 列表；若有折叠的未跟踪目录，再用 `all` 展开 |
| `all` | 同样纳入可见的未跟踪文件 | 直接让 Git 逐个列出文件，不先请求折叠目录列表 |

`normal` 和 `all` 都可能读取大量文件。`no` 和 `agent` 发现未覆盖的路径或元数据变化时会标记采集缺口。元数据相同不能证明内容未变。

忽略规则排除的未跟踪文件不保存。即使索引暂存了删除，也不代表能读取磁盘上的同名替代文件。已跟踪文件即使匹配忽略规则，仍按已跟踪文件处理。

### 修改来源与人工保护

`protectUserChanges` 默认关闭。开启后，扩展在恢复前额外检查**轮次内**的修改来源：

| 来源 | 判定依据 | 开启保护后的处理 |
| --- | --- | --- |
| 工具匹配 | 指纹连续，实际结果与 `write` 内容或 `edit` 推导结果一致 | 可用 `--safe-only` 选中，仍需通过正常检查 |
| 混合修改 | 结果不符、工具调用重叠或指纹不连续 | `direct` 和树联动拒绝覆盖；`review` 需额外批准 |
| 来源未知 | 无法可靠推导结果，或缺少足够证据 | `direct` 和树联动需交互确认，无确认界面则拒绝；`review` 核对计划后批准 |

`edit` 只在内存中推导唯一、精确、互不重叠的替换，支持 UTF-8 BOM 以及统一的 LF 或 CRLF。模糊匹配、混合换行、超出推导预算或缺少结果验证的旧 `edit` 证据按来源未知处理。**工具匹配不是作者身份证明。**

需要覆盖混合修改时，在 `review` 先检查 `/diff --undo` 或 `/diff --redo` 和对应预检，再在执行命令中加 `--allow-mixed`，如 `/undo --files-only --apply=<摘要> --allow-mixed`。不能用于 `direct`、预检或与 `--safe-only` 同用。

无论保护开关如何，**轮末之后**出现的内容、文件类型或权限冲突都会阻止正常恢复。`--allow-mixed` 也不会绕过这项检查。

### 采集失败与覆盖缺口

- **没有变化**：确认无文件变化的轮次可以跳过以查找更早的文件目标，但[跨轮写入必须单独确认](#undo)。中断标记与采集完整性分别记录；无法核实中间轮次时拒绝跨轮写入。
- **部分记录**：有些变化未覆盖。`review` 可核对并批准已记录的文件；`direct` 需显式选择路径、子仓、工具匹配的文件或交互确认。不能通过树联动或 Git 回退跨过该轮。
- **采集失败或历史缺失**：不能生成可信的完整快照时，扩展会在可行时保留失败或缺口标记，阻止文件撤销误跨到更早的轮次。重启不会消除已保存的缺口。

常见原因包括采集预算耗尽、Git 超时、文件读失败、硬链接、特殊文件、父目录为软链接、子模块变化、索引冲突或特殊索引标记（`skip-worktree`、`assume-unchanged`、`intent-to-add`）。读取失败不会被当作文件不存在。

例如 `no` 策略下，轮前已存在的未跟踪文件在轮内被 `git add`，扩展不能把它当作本轮新建的文件。仅残留 `REBASE_HEAD` 不产生变化记录；若同时有文件变化，可以恢复文件，但会拒绝该仓库的 Git 回退。

## 9. 历史存储与性能

### 状态目录和会话隔离

历史放在**工作区根目录**，不是 Pi 全局配置目录。首次创建时，根目录已有 `.agents/` 就用 `.agents/state/workspace-history-for-pi/`，否则通常用 `.pi/agent/state/workspace-history-for-pi/`。已有状态目录会继续使用；两个位置都有时拒绝自动选择。

```text
workspace-history-for-pi/
├── config.json
├── objects/
├── logs/
└── sessions/<session-id>/
    ├── turns.jsonl
    ├── git-actions-journal.jsonl
    └── restore-journal.json
```

这是主要路径示意，日志、配置和事务文件按需出现。`turns.jsonl` 记录轮次，`git-actions-journal.jsonl` 记录 Git 动作，`objects/` 按 SHA-256 跨会话去重。独立导航使重做失效时，`redo-retired` 保存失效标记的摘要，不修改对话树。

`/new` 创建独立会话；`/resume` 回到旧会话可查看保留的历史。启动清理时按 `retainSessions` 保留会话，跳过仍在使用的目录。

> [!WARNING]
> 状态目录可能包含未提交的源码和敏感内容。不要共享、提交或允许不可信用户写入它和上级目录。目录自带忽略所有内容的 `.gitignore`，清理被 Git 忽略的文件也可能删掉历史。

- **权限**：新建私有目录使用 0700，文件使用 0600。扩展在允许时收紧权限，不会仅凭所有者或权限位判断路径安全。
- **文件系统**：状态目录需支持 SQLite 文件锁和用于发布日志的硬链接；恢复时新建文件也要求目标目录支持硬链接。不支持时拒绝操作，不降级为覆盖式重命名。

### 空间配额

- `maxStoreBytes` 只限制快照对象。历史和动作日志另有总计 128 MiB 的上限；每会话的轮次日志上限为 16 MiB，Git 动作日志为 4 MiB。
- `maxStateBytes` 覆盖整个状态目录，包括对象、日志、配置和恢复副本。逻辑用量不等于文件系统物理占用；还需考虑块、inode、记账及原子替换空间。
- 已接纳事务的进度和租约关闭等管理写入可以暂时超过逻辑配额，后续普通写入会被拒绝。写入失败可能高估用量，离线 `gc` 可重新核对。

### 采集与预览开销

第一个工具调用等待轮前快照，模型首次请求不必等待。轮末还要检查受影响的路径和索引，即使仓库干净也要读索引。工具指纹读取和未跟踪路径也消耗预算；中间指纹只在内存中比较。

`maxConcurrency` 控制并行度，不限制总仓库数；`retainSessions` 控制保留数量，不是采集预算。数值上限见[配置参考](#6-配置参考)。

`/diff` 有独立的显示限制：单文件两个版本合计 1 MiB、列表最多 256 个路径、补丁最多 256 KiB 或 4000 行。预览截断或省略部分路径不代表快照缺失。

## 10. 恢复事务与异常处理

恢复先预检完整计划，再逐个写入文件并记录进度。磁盘满或进程中断时，部分文件可能已经恢复。

锁只能协调遵守同一协议的 Pi 进程，不能阻止编辑器并发保存。如果不能接受这种风险，请只查看差异或使用独立的隔离环境。Git 关联工作树仍共享仓库元数据。自动隔离后端仍是[设计提案](docs/worktree-backend.zh.md)。

### 根据日志判断下一步

1. 停止其他写入，保留现场，检查文件、Git 分支、提交和暂存区。不要直接删除日志或租约文件。
2. 若有状态目录根下的 `git-intent.json`，Git 操作可能只完成了一部分。它可能阻止初始化、写入、恢复和清理。请人工核查；`recover` 不会清除或重放 Git 意图。
3. 若有 `sessions/<会话 id>/restore-journal.json`，在原会话核对事务后执行 `/workspace-history recover`。其他会话的未完成恢复会阻止新恢复。

| 文件事务 | 失败或中断后的行为 |
| --- | --- |
| Journal v2（direct） | 按记录进度向前续做，不自动回滚 |
| Journal v3（review），`apply` | 进程中断后可继续应用；执行中捕获到写入失败时尝试转入补偿 |
| Journal v3（review），`compensating` | 逆序恢复写入前的内容。只处理可验证的状态；文件被其他程序改动时停止并保留日志 |

首次发布恢复日志前先写入、同步并校验暂存文件，不覆盖已有事务。创建文件中断后，只清理可证明属于该事务的临时链接。日志损坏、名称或身份不符、出现额外硬链接时，保留现场并人工核查。

### 升级与离线维护

升级前关闭旧会话、备份状态目录。不要让不支持会话租约（`lease.json`、`lease.lock`）的旧版本同时写入。事务未完成时不要降级到无法验证 `pendingLink` 的版本。缺少可信轮次关联的旧历史只能查看差异。

关闭所有使用该工作区的 Pi 会话，在扩展源码目录运行 `node scripts/maintenance.ts`，后接下表参数。`ROOT` 是工作区绝对路径，状态目录必须已存在。

| 参数 | 用途 |
| --- | --- |
| `gc ROOT` | 回收没有任何记录引用的对象。有会话可能还活着、状态不确定或已损坏时拒绝。 |
| `inspect-tail ROOT SESSION_ID` | 检查 `turns.jsonl` 末尾是否损坏，输出有效记录数和整份文件的摘要；不打印提示词和文件内容。 |
| `repair-tail ROOT SESSION_ID DIGEST` | 摘要对得上才修复坏掉的末尾，原文件先备份成 `turns-damaged-*.bak`。有未完成的恢复日志或 Git intent 时拒绝。 |
| `release-crashed-lease ROOT SESSION_ID` | 确认旧进程已经退出后，把它遗留的租约标记为关闭；抢不走活进程持有的锁。 |
| `resume-prune ROOT` | 处理上次中断的会话清理。 |

离线 `gc` 可以核对用量并回收经验证的未发布日志暂存文件。它不会扫描删除工程目录中缺少有效事务凭据的临时文件。

## 11. 常见问题

| 问题 | 先检查什么 |
| --- | --- |
| `/undo` 提示只读？ | 用 `/workspace-history status` 查看实际模式。设置页的本地覆盖优先于项目配置。 |
| 为什么文件撤销后对话还在？ | 仅文件撤销不移动对话。下次若想一起退回，用 `direct` 的 `/undo --with-conversation`。 |
| `/diff` 和 `/diff --undo` 显示不同轮次？ | 前者按对话分支查历史，后者跳过已撤销的文件。见[端口示例](#diff)。 |
| `/tree` 导航后文件没变？ | 检查 `direct`、`fileRestore`、`treeRestore` 和跨越的历史是否完整。仅开启 `conversationRestore` 不够。 |
| 为什么不能 `/redo`？ | 新提示词和独立导航都会使重做失效。若只是文件冲突，请先保留外部修改，勿强行覆盖。 |
| Agent 新建的文件没有被撤销？ | 默认 `no` 不保留未跟踪内容。为后续轮次选择合适的[采集策略](#未跟踪文件策略)，旧快照不会补录。 |
| 为什么提示混合修改？ | 工具结果与预期不一致或指纹不连续。先查看差异；`/undo --files-only --safe-only` 可排除整个风险文件。 |
| 为什么撤销后 Git 仍显示改动？ | 普通撤销不移动 HEAD、不改暂存区。先核对分支、提交和工作区，不要直接重置。 |
| Android 工程只看到一个仓库？ | 检查启动目录和 `projects`；需要跨仓时从 `repo` 根启动。 |
| 为什么出现 `/undo:1`、`/undo:2`？ | 同名扩展或提示模板会使 Pi 给所有冲突命令加后缀。查看启动提示中的实际名称，或停用冲突项。 |
| 可以和 `pi-undo-redo` 同时使用吗？ | 不建议。已知冲突会阻止对话撤销和树联动，检测不到冲突也不能保证没有其他写入者。 |
| 上次恢复中断或空间不足？ | 先[核对事务日志](#10-恢复事务与异常处理)。需要回收无引用对象时关闭所有相关会话，再执行离线 `gc`。 |

## 12. 开发与测试

在扩展源码目录运行（以下使用 POSIX shell）。部分测试断言中文界面文本，单独运行测试时请指定与发布脚本相同的语言环境：

```sh
npm install
npm run typecheck
LC_ALL=zh_CN.UTF-8 npm test
npm run verify:release
```

真实宿主测试要求 Pi SDK 1.8.x，优先使用 `PI_TEST_HOST_ROOT`，否则查找 peer 依赖或 `PATH` 中的 `pi`。如自动发现的版本不符，指定包含 SDK 的 `package.json` 的目录：

```sh
PI_TEST_HOST_ROOT=/path/to/pi-coding-agent npm run verify:release
```

`verify:release` 执行类型检查，在临时主目录和临时 Pi 配置中运行测试，固定 `LC_ALL=zh_CN.UTF-8`。真实 SDK 导航及文件内容、终端渲染、跨进程互斥和磁盘错误恢复均为必测项。无测试、跳过测试、关键用例缺失或检查失败都不能通过。

性能排查可运行 `node scripts/probe.ts /path/to/workspace`。它测量范围解析、一次并行状态查询和最多五个项目的抽样检查，不是完整轮次采集耗时。请在可丢弃的仓库中演练故障恢复。
