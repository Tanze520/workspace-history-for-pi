# workspace-history-for-pi

[English](README.md) | **中文**

这个 pi 扩展用来**查看、撤销、重做 Agent 在一轮对话里改过的文件**：`/diff` 看改了什么，`/undo` 把文件改回这一轮之前，`/redo` 再把撤销掉的改动做回来。普通 Git 仓库和 Android `repo` 工作区（一个根目录下有多个子仓）都能用。

扩展比较轮前和轮末快照，并核对 Pi `write` / `edit` 操作前后的文件指纹。**工具匹配不能证明只有 Agent 改过文件**。若恢复时内容或文件类型、权限与记录不符，扩展仍会拒绝覆盖。请另做备份。

默认设置是"只记录、只查看、不改任何东西"。要真正撤销，得自己选一种模式（见下文「三种模式」）。

## 先弄清三件互相独立的事：文件、对话、Git

一次撤销可以只动其中一件，也可以组合。下表是各种组合**成功之后**的结果：

| 撤销方式 | 工作区里的文件 | pi 对话 | Git（分支、提交、暂存区） |
| --- | --- | --- | --- |
| 仅文件 | 回到这一轮之前 | 不动，这一轮还留在对话里 | 不动 |
| 仅对话 | 不动 | 退回你发这条提示词之前 | 不动 |
| 文件 + 对话 | 回到这一轮之前 | 退回你发这条提示词之前 | 不动 |
| 文件 + 对话 + 回退 git 状态 | 回到这一轮之前 | 退回你发这条提示词之前 | 执行确认框里列出的 Git 动作（见下文「Git 回退」） |

默认的 `readonly` 模式下这些都不能用；`review` 模式只有"仅文件"；"含对话"和"Git 回退"只在 `direct` 模式下提供。

## 举个例子：端口从 8080 改成 9090

假设你让 Agent 把 `server.conf` 里的端口改成 `9090`。

- 先 `/diff`：看到 `server.conf` 从 `8080` 变成 `9090`。这一步不碰任何文件。
- 撤销时选"仅文件"：端口回到 `8080`，对话里这一轮还在，Git 也不变。（`review` 模式下没有菜单，改成先 `--dry-run` 再 `--apply=<摘要>`。）
- 如果 Agent 改成 `9090` 之后，你自己又把它改成了 `7777`：扩展一查，文件和它记录的 `9090` 对不上，就**拒绝覆盖你的修改**，什么都不写。
- 如果撤销包含对话：对话退回你发这条提示词之前。有输入框的客户端会把原来的提示词填回输入框，但**不会自动发送**。
- 撤销之后可以 `/redo` 重做（`review` 模式下同样要先预览再执行）。重做只重放文件，不重放 Git 动作。

## 默认（readonly 模式）能用的命令

| 命令 | 作用 |
| --- | --- |
| `/diff [n]` | 看当前对话分支上倒数第 `n` 个有文件变化的记录；省略 `n` 看最近一个。先列出文件和增删行数；有界面的客户端可以再选一个文件看补丁。交互终端里是一个查看器：↑↓ 或 j/k 滚动，Space/b 翻页，g/G 跳到开头/结尾，q、Esc 或 Enter 关闭。关闭记录后仍然可用。 |
| `/diff --undo`、`/diff --redo` | 分别查看下一次仅文件撤销、重做的范围和方向（不写文件）。纯对话 redo 没有文件差异。 |
| `/undo --dry-run` | 只检查、不写入：核对每个文件当前的内容和保存的历史数据，逐项列出将要"创建 / 替换 / 删除"的文件及其前后状态，最后给出一个计划摘要（64 位十六进制）。 |
| `/undo`、`/redo` | 撤销 / 重做。默认的 readonly 模式会拒绝并提示；review 模式要分两步；direct 模式有菜单。见下文「三种模式」。 |
| `/workspace-history status` | 显示：开关状态、模式、未跟踪文件策略、实际作用的仓库列表、根文件白名单、状态目录、逻辑状态用量、语言、`/tree` 联动开关、当前分支的记录数、最近一次警告、被跳过的子仓。 |
| `/workspace-history settings` | 修改所有设置。记录、模式、语言立即生效。按 `Tab` 切换到其他配置，`↑/↓` 选择，`Enter` 编辑，`r` 清除本地覆盖，`Esc` 返回。第二页保存后执行 `/reload`。 |

`/undo`、`/redo`、`/diff` 就是本扩展的命令，没有 `/workspace-history` 长名；`/workspace-history` 只剩 `settings | status | recover`。如果别的扩展或提示模板也注册了同名命令（比如 pi-undo-redo 的 `/undo`），pi 会把**所有**同名的都加上数字后缀（`/undo:1`、`/undo:2`），裸的 `/undo` 谁也调不到；本扩展启动时会提示自己被改成了哪个名字。不想看到这种情况，只能卸载或禁用另一个同名扩展。但**命令名不冲突，不等于两个扩展不会同时改文件**。

几个前提：

- 项目必须先在 pi 里设为可信。否则扩展不执行 Git、不创建历史，`/workspace-history status` 只会显示"不可用"，原因是未信任此项目；设为可信后 `/reload`。
- 项目配置在工作区根目录（Git 仓库根或 repo 根）的 `.pi/settings.json` 的 `workspaceHistoryForPi` 下。设置页写入工作区状态目录的 `config.json`，优先于项目配置，**不会改写 `.pi/settings.json`**。数字输入整数（字节或毫秒），路径列表输入 JSON 数组（如 `["kernel","vendor/device"]`），`Ctrl+U` 清空。涉及写入权限、采集范围的修改要再次确认。RPC 通过选择和输入框编辑；print 仅显示，不能交互修改。
- 扩展不往模型请求里塞快照，不改系统提示词，不注册模型工具。
- 交互终端的状态栏会显示 `⟲ wh:N`（当前对话分支上有 N 轮带变化的记录）、`⟲ wh:readonly`、`⟲ wh:off`，或者 `⟲ wh`（还没有记录）；最近一轮涉及 Git 变化时再加 `⚠git`。

## 三种模式：readonly（默认）、review、direct

模式有两种改法：设置页 `/workspace-history settings`，改动写进状态目录的 `config.json`，当前会话立即生效；或者改工作区根目录 `.pi/settings.json` 里的 `mode`，改完要 `/reload`。设置页写入的标记优先于 `settings.json`，模式菜单里选 `default` 可以清掉它。旧名 `observer` / `restore` / `legacy` 是别名，完全等价。

工作区的记录开关跨会话生效。通过设置页关闭后，其他 Pi 会话会在下一次采集、工具采样或保存时检查开关。即使快速关闭再打开，中间跨过开关变更的旧轮次也不会继续发布。关闭不会删除先前已保存的内容。请用设置页切换，直接编辑配置文件不会生成新的记录版本。

| `mode` | 记录历史 | `/diff`、`--dry-run` | 仅文件的撤销和重做 | 含对话的撤销、`/tree` 联动 | Git 回退 | `/workspace-history recover` |
| --- | --- | --- | --- | --- | --- | --- |
| `readonly`（默认，只读） | 会 | 会 | 不会 | 不会 | 不会 | 不会 |
| `review`（审查后写入） | 会 | 会 | 会，但要两步确认 | 不会 | 不会 | 会 |
| `direct`（直接执行） | 会 | 会 | 会 | 对话看 `conversationRestore`，联动看 `treeRestore` | 还需 `gitActions: true` | 会 |

### readonly：只读，只记录、只查看

默认值。除了上面的命令，其余一律拒绝，并提示 readonly 模式只允许记录、diff 和 dry-run。发现上次没做完的恢复日志会提示，但不会替你续做。`treeRestore`、`gitActions` 在这个模式下不起作用。

### review：审查后写入，仅文件，先预览再执行

用 `/workspace-history settings`（模式里选 review），或者在工作区根目录的 `.pi/settings.json` 里设置：

```json
{
  "workspaceHistoryForPi": {
    "mode": "review"
  }
}
```

然后分两步。先预览：

```text
/undo --files-only --dry-run
```

输出里有一行"计划摘要"。看清楚之后，带着摘要执行：

```text
/undo --files-only --apply=<计划摘要>
```

- 摘要不对，或者期间计划变了，都会拒绝；真正写入之前会把所有检查重新做一遍。不带 `--files-only`、或者想用它做对话 / Git 组合，也都会被拒绝。
- `/redo` 同样两步：`/redo --files-only --dry-run`，再 `/redo --files-only --apply=<摘要>`。
- 可用 `--files-only --path=app/core/main.c` 或 `--files-only --project=app/core` 在**同一轮**内选择一个文件或子仓（参数不含空白，路径相对工作区）。预览和应用必须带同样的选择；未匹配不会继续往前找。重做只重放刚刚撤销的部分，不再传选择参数。
- 只撤销工具匹配的文件：`/undo --files-only --safe-only --dry-run`，核对后执行 `/undo --files-only --safe-only --apply=<摘要>`。direct 模式用 `/undo --files-only --safe-only`，或在菜单中选择“仅恢复工具匹配的文件”。没有匹配时拒绝，不会去更早的轮次寻找。`/redo` 不带 `--safe-only`，只重做实际撤销的文件。
- 开启 `protectUserChanges` 后，若确实要连**混合修改**一起覆盖，请先检查 `/diff --undo` 或 `/diff --redo` 和本次 dry-run，然后在对应的 review 执行命令中加 `--allow-mixed`（例如 `/undo --files-only --apply=<摘要> --allow-mixed`）。它不能用于 direct、dry-run 或与 `--safe-only` 同用，也不会绕过文件冲突检查。
- 这个模式**有意不支持**含对话的撤销和 Git 回退。
- 写入使用 Journal v3：每改一个文件记一次进度；中途失败时会尝试把已改的文件按相反顺序改回去，但只在该文件仍然和本次事务的目标完全一致时才改。如果中间有别的程序改过它，就停下来，保留一份 `compensating`（补偿中）状态的日志等你处理。

### direct：直接执行，0.1.x 的完整行为

```json
{
  "workspaceHistoryForPi": {
    "mode": "direct",
    "untrackedFiles": "all"
  }
}
```

`undoDefault` 决定 direct 模式下无参数 `/undo` 的行为：`ask`（默认，TUI 弹菜单，其他客户端仅文件）、`files`、`conversation` 或 `both`。`fileRestore: false` 禁止文件写入、Git 回退、树联动写入和 recover。只退对话的配置示例：`mode: "direct"`、`undoDefault: "conversation"`、`conversationRestore: true`、`fileRestore: false`、`treeRestore: false`。`/redo` 默认按原模式重做，不执行 Git 动作；不兼容的参数会拒绝。`--apply` 只供 review 使用。

如果当前会话与磁盘上的恢复权限或项目范围不一致，会拒绝写入，请先 `/reload`。TUI 和 RPC 都按最终生效的模式确认：选择 `direct` 或清除覆盖后回落到 `direct` 都必须再次确认。若菜单打开后继承的模式变了，重新打开设置页再选择。direct 的文件恢复使用 Journal v2，中断后只能继续，不能自动回滚。

## 什么时候能撤对话？（仅 direct 模式）

`/tree` 是 pi 自带的对话导航命令。`treeRestore` 只控制本插件是否跟随导航恢复文件。`conversationRestore` 显式设置后独立控制对话撤销；未设置时继承 `treeRestore`，以兼容旧配置。

要出现含对话的选项，得同时满足：

1. `mode: "direct"`；
2. `conversationRestore` 生效为 `true`，并确保只有本扩展负责恢复，关闭 `pi-undo-redo` 等冲突扩展；
3. 当前对话位置正好停在这一轮的末尾——中间没有发过新提示词，也没有手动切换过分支。

扩展还会查一下有没有装已知会冲突的扩展（比如 pi-undo-redo），有就拒绝。但没查到不代表没有别的扩展在写文件。另外，由扩展 API 以自定义消息触发的那一轮只能恢复文件，不能撤对话。

- 想明确指定，用 `/undo --files-only`（只动文件）、`/undo --conv-only`（只退对话）或 `/undo --with-conversation`（文件 + 对话）。
- `/tree` 联动的例子：两轮先后把端口改成 `9090`、`9999`。用 `/tree` 回到第一轮结束处，交互终端会问：文件 + 对话，还是仅对话？选"文件 + 对话"，检查通过后端口回到 `9090`；检查发现冲突，就只能选"仅对话"或取消。非交互客户端（RPC、print）没有这个菜单：检查通过就自动恢复文件，有冲突就跳过文件恢复并提示。`/tree` 联动**不做任何 Git 动作**，不切分支。
- 导航被取消：不写任何文件。对话已经移走、文件随后恢复失败：会提示失败，这时对话和文件可能对不上。
- 新提示词、独立对话导航或完成 `recover` 都会使 `/redo` 失效。仅移动对话位置不会重置已撤销文件的状态；重启时按会话最近的文件操作恢复状态，而不是按历史节点猜测。切回原 Git 分支不会把另一分支的文件加入重做。

## Git 回退：回到 main，保留 feature/x 和它的提交（仅 direct 模式）

假设轮前在 `main` 的提交 **A**。Agent 新建并切到 `feature/x`，改了 5 个文件，提交为 **B**。

**只选"文件 + 对话"：** 扩展不切分支。文件回到轮前内容，Git 仍停在 `feature/x` 的 B，所以 `git status` 会显示未提交改动。扩展会列出可以手动执行的命令（比如 `git checkout main`、`git reset --soft <A>`），只是提示，不会替你执行。

**选"文件 + 对话 + 回退 git 状态"：** 如果这一轮只涉及一个 Git 仓，并且能通过普通的分支切换还原，那么：

- 确认框里写着将要执行的 `git checkout` 命令（带 `--no-overwrite-ignore --no-guess --no-recurse-submodules` 这几个保险参数），并说明保留 `feature/x` 及其提交 B。确认后切回 `main` 的 **A**，文件和暂存区（下次提交准备使用的内容）由这次切换恢复。
- `feature/x` 仍指向 **B**。**没有删分支，也没有撤掉 B。** 这次切换不进入 `/redo`，旧的 redo 记录也会被清空，避免把 B 的文件重放到 `main` 上。想继续 B 上的工作，自己切回 `feature/x`。
- 下面任一情况都会拒绝，绝不强制切换：`main` 已经前进到 **C**；`feature/x` 不再指向 **B**；执行当时工作区或暂存区有任何改动（包括未跟踪文件）；确认之后现场又变了。
- 如果对话已经退回、Git 随后失败，扩展会明确提示只完成了一部分。

这个例子只切分支。Git 回退还可能做别的动作，所以**执行前一定看清确认框**。Git 回退是本扩展里唯一会改动 Git 仓库的操作，而且只有下面三条命令；不强制切换、不 `stash`、不 `clean`、不 `reset --hard`，执行时还会禁用 Git 钩子。"切回原分支"和"撤销提交"都要求执行当时 `git status` 完全干净（连未跟踪文件都不能有），所以 Agent 的改动如果没全部提交，Git 回退会被拒绝，只剩文件撤销。

| 动作 | 实际命令 | 什么时候会做 | 做完的结果 |
| --- | --- | --- | --- |
| 切回原分支 | `git checkout --no-overwrite-ignore --no-guess --no-recurse-submodules <分支> --` | 本轮 HEAD 换了分支。轮前就是 detached HEAD 时，以 detached 方式切回轮前提交；轮前的分支已经不存在或移动过，就拒绝 | 回到轮前分支，文件和暂存区由切换恢复；本轮新建的分支和提交都保留 |
| 撤销提交 | `git reset --soft <轮前提交>` | Agent 在同一分支上提交了新提交，区间内没有 merge 提交 | 分支指针退回轮前提交；文件和暂存区先不动，随后由扩展按记录恢复。提交可能已推送、或 HEAD 是 detached 时，要二次确认 |
| 恢复暂存区 | `git update-index -z --index-info` | 本轮暂存区变了，而且 HEAD 也动过、或者本轮没有文件变化 | 暂存区恢复到轮前快照；先在私有的 `index.lock` 里构建并核对，再替换 |

要启用它：

1. 在工作区根目录的 `.pi/settings.json` 里，把 `workspaceHistoryForPi` 下的 `mode` 设为 `"direct"`，`treeRestore` 和 `gitActions` 都设为 `true`。仍然只让一个扩展负责恢复文件。
2. 菜单里只有在本轮记录到分支 / 提交 / 暂存区变化、并且对话位置能核对时，才显示这个选项。**看到选项不等于能执行**：确认前后都会重新检查实际状态。
3. 非交互终端要明确传 `/undo --git`，而且客户端要能弹出确认框（RPC 或交互终端；print 模式不行）。

## 从哪里启动，决定记录哪些仓库

- **普通 Git 仓库：** 当前目录和上层都没有 `.repo/` 时，记录当前 Git 工作树。
- **Android `repo` 工作区：** 向上找到 `.repo/` 所在的目录，作为工作区根。
  - 从根目录启动：记录 `.repo/project.list` 列出的全部子仓（`#` 开头的行和空行忽略）。
  - 从某个子仓里启动：只记录那个子仓；子仓嵌套时取最内层。启动目录在根目录下、却不在任何子仓里时，和从根目录启动一样记录全部子仓。
  - `projects` 是精确子仓名列表，例如 `["kernel","vendor/device"]`。`[]`（默认）沿用启动范围，名单不能扩大范围；范围外不受保护。父仓不会重复采集清单中已验证的独立嵌套子仓。
  - 清单读不出来、启动后被改动过、或者某个子仓不是可用的 Git 工作树：扩展**不会**只拿剩下的部分去记录和恢复，而是提示原因并停手（不记录、不恢复）。用 `/workspace-history status` 看原因，修好后 `/reload`。
- **repo 根目录下的散文件：** 根目录下不属于任何子仓的文件（比如 `build-all.sh`）默认不记录。要记录，在工作区根目录的 `.pi/settings.json` 里点名：

```json
{
  "workspaceHistoryForPi": {
    "rootFiles": ["build-all.sh"]
  }
}
```

规则：

- 只在 `repo` 工作区、并且从根目录启动时生效；其他情况直接忽略。
- 填相对根目录的准确文件路径（可以带子目录，比如 `scripts/env.sh`）。不能是目录、通配符；不能含 `.git`、`.repo` 或状态目录（`.agents/state`、`.pi/agent/state`）；不能超出工作区；不能和任何子仓（包括被跳过的）重叠；也不能位于嵌套的 Git 工作树里。填错名字会导致扩展初始化失败，`/workspace-history status` 会给出原因。
- 文件可以还不存在：Agent 新建它会被记录，撤销时会删掉。
- 对这些文件不执行任何 Git 命令。它们在 `/diff`、撤销菜单、dry-run 和补丁标题里都显示为相对工作区根目录的路径（如 `envsetup.sh`、`scripts/env.sh`），不带任何前缀；子仓里的文件带 `子仓/` 前缀。
- 某个名字后来从白名单里移除，旧记录就不能再用它恢复文件。

## 会记录什么，不会记录什么

一轮从发送提示词持续到 Agent 停止。正常记录包含文件与 Git 变化，纯问答可用 `/undo --conv-only` 撤回。采集失败、历史缺失或检测到未覆盖的路径变化都会阻止文件撤销越过该轮，即使重启 Pi。若只记录了部分变化，可在 review 模式核对摘要后恢复已记录的部分，或在 direct 模式下明确选择路径、子仓、工具匹配的文件或交互确认。不会自动联动 `/tree` 或回退这一轮的 Git 状态。

会记录：

- 被跟踪文件的修改、新建、删除、权限位变化、重命名；软链接（记录它指向哪里）；二进制文件（保存内容，`/diff` 里只标"二进制"）。
- Git 状态：HEAD 有没有动、本轮新建了哪些提交（以及是否可能已推送）、暂存区有没有变、stash 有没有变、有没有进行中的 merge / rebase 等。
- `untrackedFiles`：`no`（默认）比较未被忽略的未跟踪路径和文件元数据，不读取这些文件的内容。`agent` 额外保存 Pi `write` / `edit` 明确操作的非忽略目标（以首次调用前为准）。其他未跟踪文件出现元数据变化时标记采集缺口，阻止误撤销更早的轮次。元数据只能提示可能发生变化，不能证明内容完全相同。要恢复 shell 修改的未跟踪文件，选 `normal` 或 `all`。
- **工具匹配**要求文件指纹连续，且实际写入与 `write` 内容或 `edit` 的预期结果一致。插件只在内存中推导唯一、精确、互不重叠的替换，支持 UTF-8 BOM 和统一 LF 或 CRLF。结果不一致、调用重叠或指纹断裂会标为**混合修改**；模糊匹配、混合换行、超出推导预算或缺少验证证据的旧 `edit` 记录均按**来源未知**处理。旧记录仍可查看。
- 在“本地配置”开启 `protectUserChanges`（默认关闭）后 `/reload`：direct 和 `/tree` 阻止恢复混合修改，未知来源需确认，无确认界面就拒绝。review 覆盖混合修改还需 `--allow-mixed`。指纹是结果验证，不是文件锁或作者证明。

不会记录：

- Git 忽略的未跟踪文件。索引里暂存的删除不代表允许读取磁盘上的同名替代文件；路径权限有歧义时采集停止。已经跟踪的文件即使匹配忽略规则，仍按跟踪文件处理。
- 默认策略下的未跟踪文件。所以撤销**不会**删除 Agent 新建的未跟踪文件，但它的"新建"也没法通过本扩展撤销。

下面这些情况会让这一轮**没有记录**——扩展宁可不留记录，也不留一份错的：

- 超过下面表里的任何限制，或某条 Git 命令超时。
- 要读的文件读不出来（权限、I/O 错误）。"读不到"不会被当成"原来没有这个文件"。
- 碰到处理不了的东西：有未合并（冲突）条目的索引、硬链接、改动的子模块、变化路径里出现目录或特殊文件、索引里的 skip-worktree / assume-unchanged / intent-to-add 标记、路径的上级目录是软链接。
- `untrackedFiles: "no"` 时，轮前就存在的未跟踪文件在轮内被 `git add`：扩展无法证明它轮前不存在，整轮放弃。

只有残留的 `REBASE_HEAD` 而没有别的变化，不会产生记录；如果一轮有文件变化又带着它，文件照常可撤销，但那个仓库的 Git 回退会被拒绝。

## 开销和限制

Agent 的**第一个工具调用**会等轮前快照拍完再执行（模型的第一次请求不等）。一轮结束还要检查受影响的文件和 Git 索引；仓库是干净的也要读索引，所以**一次 `git status` 的时间不等于一整轮的采集时间**。想实测，用 `node scripts/probe.ts <目录>`。 工具指纹读取和未跟踪路径名也计入采集预算；中间指纹仅在内存中比较，超限时停止采集，不会降级为无变化轮次。

| 设置（`workspaceHistoryForPi` 下） | 默认 | 最高可设到 | 限制什么 |
| --- | ---: | ---: | --- |
| `maxFileBytes` | 16 MiB | 128 MiB | 单个文件的大小（包括从 Git 对象取回的旧内容） |
| `maxTurnBytes` | 64 MiB | 512 MiB | 一轮里读取和保留的总字节数（轮前 + 轮末合计） |
| `maxPathsPerTurn` | 4096 | 100000 | 一轮里涉及的路径数 |
| `turnTimeoutMs` | 60000 ms | 300000 ms | 轮前 + 轮末两次观察的总时间；不含 Agent 干活的时间 |
| `gitTimeoutMs` | 30000 ms | 300000 ms | 单条 Git 命令的超时 |
| `maxGitOutputBytes` | 16 MiB | 64 MiB | 单条 Git 命令 stdout + stderr 合计的大小 |
| `maxConcurrency` | 8 | 16 | 并行采集和 Git 命令的并发数 |
| `maxStoreBytes` | 512 MiB | 32 GiB | 所有会话共用的快照对象总量 |
| `maxStateBytes` | 512 MiB | 32 GiB | 整个状态目录的逻辑内容量：配置、日志、Journal、救援副本、原子替换的余量 |
| `retainSessions` | 3 | — | 保留多少个会话目录（含当前会话）；正在使用的会话不会被删 |

`.pi/settings.json` 里的数值超过上限会被截断；设置页则直接拒绝越界输入。`log: true` 在状态目录写 `logs/workspace-history.log`（最多 1 MiB）。

`/diff` 的预览另有自己的上限：单个文件前后两份合计 1 MiB、列表最多 256 个路径、补丁最多 256 KiB / 4000 行；超出的部分会标"已截断"或"更多文件已省略"。**预览被截断不等于快照丢了。**

## 历史存在哪，怎么配额

- 状态目录在**工作区根目录下**，不在 pi 的全局配置目录里。第一次创建时，根目录有 `.agents/` 就用 `.agents/state/workspace-history-for-pi/`，否则用 `.pi/agent/state/workspace-history-for-pi/`。已有的目录会继续用；两个都存在时扩展拒绝自己挑一个，初始化失败并提示，需要你手动处理。
- 历史按 pi 会话保存：`sessions/<会话 id>/turns.jsonl` 是记录，`sessions/<会话 id>/git-actions-journal.jsonl` 是 Git 动作日志，文件内容存在 `objects/` 里（按 SHA-256 去重，所有会话共用）。`/new` 开新会话后看不到旧会话的记录；`/resume` 回到旧会话则能看。已关闭的旧会话按 `retainSessions` 保留，多余的在下次启动时清理。 独立导航会在该会话的 `redo-retired` 保存失效标记的摘要，不写入对话树。
- 状态目录里有你未提交的文件内容，**不要共享或提交它**。目录权限 0700、文件 0600，并自带一个内容为 `*` 的 `.gitignore`；但"清理被 Git 忽略的文件"之类的操作会把它一起删掉。
- 需要可写、支持 Node 内置 SQLite 文件锁的本地文件系统。发布恢复日志需要状态目录所在文件系统支持硬链接；创建待恢复的文件也需要其所在目录支持硬链接。不支持时拒绝写入，不会降级成覆盖式重命名。扩展不以所有者或权限位为准入条件，但会拒绝不安全的路径、异常链接或特殊文件，并在允许时收紧状态目录及文件权限。不要让不可信用户写入状态目录或其上级目录。
- 配额：历史和动作日志有独立的上限（两个日志合计 128 MiB；`turns.jsonl` 每会话 16 MiB，`git-actions-journal.jsonl` 每会话 4 MiB），不计入 `maxStoreBytes`；它们计入 `maxStateBytes`（1 KiB 固定记账余量和文件系统块 / inode 开销除外）。写入失败时用量可能被多算，离线 `gc` 会重新核对。物理剩余空间单独检查。已接纳的 Journal 进度和关闭租约这类管理写入可以暂时超过逻辑配额，以便安全收尾；之后的普通写入会被拒绝。
- 显示语言的优先级：设置页写入的 `config.json` > `settings.json` 的 `language` > 系统区域 > 默认**英文**。语言有三种：简体中文（`zh`）、繁體中文（`zh-Hant`）、English（`en`）。系统区域（`LC_ALL` / `LC_MESSAGES` / `LANG`）以 `zh` 开头时，`zh_TW` / `zh_HK` / `zh-MO` / `zh-Hant` 选繁体，其余选简体；不是 `zh` 开头选英文。`settings.json` 里写成 `zh-TW`、`zh_HK` 这类区域写法也会被规范化。设置页的「语言」行每按一次 `Enter` 按 简体 → 繁体 → 英文 循环。设置页写入的 `enabled` 标记同样优先于 `settings.json` 的 `enabled`。
- 模式的优先级：设置页写入的 `config.json` > `settings.json` 的 `mode` > 默认 `readonly`。设置页每一项都标明当前值来自哪里；模式菜单里的 `default` 会清掉设置页写入的标记。

## 恢复不是"要么全成、要么全退"

扩展先做完整检查，然后一个文件一个文件地替换，每改一个记一次进度。所以：

- 改到第 3 个文件时磁盘满了，前两个可能已经改回去了；`review` 模式的补偿本身也可能失败。
- 锁只能协调配合的 pi 进程，拦不住你的编辑器保存。如果不能接受并发保存被覆盖，只用 `/diff`，或者到另一个 worktree 里做恢复。
- 可选的"隔离 worktree 后端"目前只是设计稿，见 `docs/worktree-backend.md`。
- 首次发布恢复日志时先写入并验证临时文件，不覆盖已有事务。若创建文件时中断，恢复流程只会清理能证明属于该事务的临时链接。旧日志损坏、命名不符、文件被替换或出现额外硬链接时，请保留现场并人工核查。

| 看到的文件 | 它是什么 | 该怎么办 |
| --- | --- | --- |
| `sessions/<会话 id>/restore-journal.json` | 文件恢复的进度。v2 只能向前继续；v3 有 `apply`（正在改）和 `compensating`（正在改回去）两个阶段。 | 先核对工作区，再在**原来的会话**里运行 `/workspace-history recover`，它会把中断的那一步接着做完：`apply` 阶段继续改，`compensating` 阶段继续改回去。别的会话有未完成的恢复时，同一工作区的新恢复都会被拒绝。任何一次显式完成的恢复都会清空 redo 记录，而不是去猜原来的撤销 / 重做意图。`readonly` 模式下 `recover` 不可用。 |
| `git-intent.json`（在状态目录根） | Git 回退可能只做了一部分。它存在时会阻止所有文件和 Git 写入、`recover`、会话清理，甚至扩展初始化。 | 留着它，人工核对分支、提交、暂存区和文件。`recover` 不会清除，也不会重放它。 |

**升级：** 先关闭旧会话、备份状态目录。这个版本用会话租约（`lease.json` + `lease.lock`）标记哪些会话还在用历史；不要让不支持租约的旧版本和新版本同时写同一个状态目录。旧版本留下的、没有可靠轮次关联的记录只能 `/diff`，不能撤销或重做，仅文件模式也不行。 恢复未完成前，不要切回不了解 `pendingLink` 凭据的旧版本。首次发布日志前中断产生的未发布暂存文件可由离线 GC 在校验后处理。工程目录内没有有效凭据的临时文件不会自动删除。

**离线维护：** 关闭所有 pi 会话，在扩展源码目录运行 `node scripts/maintenance.ts`，再加下面的参数。`ROOT` 填工作区的绝对路径；状态目录必须已经存在。不要为了让报错消失直接删日志或租约文件。

| 参数 | 用途 |
| --- | --- |
| `gc ROOT` | 回收没有任何记录引用的对象。有会话可能还活着、状态不确定或已损坏时拒绝。 |
| `inspect-tail ROOT SESSION_ID` | 检查 `turns.jsonl` 末尾是否损坏，输出有效记录数和整份文件的摘要；不打印提示词和文件内容。 |
| `repair-tail ROOT SESSION_ID DIGEST` | 摘要对得上才修复坏掉的末尾，原文件先备份成 `turns-damaged-*.bak`。有未完成的恢复日志或 Git intent 时拒绝。 |
| `release-crashed-lease ROOT SESSION_ID` | 确认旧进程已经退出后，把它遗留的租约标记为关闭；抢不走活进程持有的锁。 |
| `resume-prune ROOT` | 处理上次中断的会话清理。 |

## 不安装，先试试

需要 Git 和 Node ≥ 22.19。真实宿主验收用的是 pi 1.8.0，不代表其它 pi 版本也验证过。用一个可以随时丢弃的仓库和一份临时 pi 配置，免得影响日常环境：

```sh
cd /path/to/disposable-workspace
trial_agent_dir=$(mktemp -d)
PI_CODING_AGENT_DIR="$trial_agent_dir" pi --no-extensions -e /absolute/path/to/workspace-history-for-pi/extensions/index.ts
```

只给准备试用的项目授信。审过代码、试过之后，可以从本地安装：`pi install /absolute/path/to/workspace-history-for-pi`，或从 GitHub 安装：`pi install git:github.com/Tanze520/workspace-history-for-pi`。

## 开发与验收

在扩展源码目录运行：

```sh
npm install
npm test
npm run typecheck
PI_TEST_HOST_ROOT=/path/to/pi-coding-agent npm run verify:release
node scripts/probe.ts /path/to/workspace
```

`npm test` 和 `verify:release` 会自动寻找已安装的 pi 1.8 包（通过 peer 依赖，或者 `PATH` 里的 `pi`）；找不到时用 `PI_TEST_HOST_ROOT` 指定。`verify:release` 是 POSIX 平台的发布门槛：用真实的 pi 1.8 SDK 检查对话位置和文件内容、实际终端列宽下的渲染、两个进程之间的互斥，以及在临时目录里注入磁盘错误后的恢复。类型检查失败、任何测试被跳过、关键用例缺失，都算不通过。别在日常仓库里演练故障恢复。
