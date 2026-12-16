# 变更日志

[English](CHANGELOG.md) | **中文** · [使用手册](README.zh.md) · [升级迁移](#升级迁移)

## 未发布

`package.json` 仍标记为 `0.2.0`。本节记录开发分支相对 [0.2.0 基线](#020) 的变更，不代表已经发布新版本。下一版本号和发布日期尚未确定。

### 不兼容变更

- 调用 `/workspace-history undo`、`/workspace-history redo`、`/workspace-history diff` 的脚本和快捷键必须改用独立命令。升级后请检查是否有命令重名。
- 设置页取代了旧的记录开关和语言命令。非交互客户端不能再通过旧命令修改设置。
- 中断、纯问答或仅文件撤销后，不再自动撤销更早轮次的文件。即使在 `review` 下也必须交互确认目标轮次。非交互环境禁止跨轮写入，仍可预检。

### 新增

- `/workspace-history settings` 支持编辑全部 23 项设置，提供本地覆盖、校验和确认。记录开关、模式和语言立即生效；高级设置需 `/reload`。
- 在简体中文（`zh`）和英文（`en`）之外增加繁体中文（`zh-Hant`）。设置页按简体 → 繁体 → 英文循环切换。
- `fileRestore`、`conversationRestore` 和 `undoDefault` 分别控制文件恢复权限、对话导航权限和 `/undo` 的默认操作。纯问答也可仅撤销对话。
- `projects` 可缩小 Android `repo` 采集范围。`/undo --files-only` 可用 `--path` 或 `--project` 选择本轮内的文件或子仓，重做只重放已撤销的部分。
- `untrackedFiles: "agent"` 额外采集 Pi `write`、`edit` 明确操作且允许采集的未跟踪文件，不会顺带保存其他未跟踪文件的内容。
- `/diff --undo` 和 `/diff --redo` 按实际方向显示下一次文件变化。差异视图支持权限变化，差异和预检都会标明工具匹配、混合修改或来源未知。
- `--safe-only` 只选择工具匹配的文件。开启 `protectUserChanges` 后，直接恢复拒绝混合修改，来源未知时要求确认；审查模式下覆盖混合修改还需 `--allow-mixed`。

### 调整

- 三种模式的规范名称改为 `readonly`、`review` 和 `direct`，默认仍只读。状态信息显示实际生效的模式及本地化名称。
- 未显式配置语言时，扩展依次读取 `LC_ALL`、`LC_MESSAGES`、`LANG`。中文区域中的 Hant、TW、HK、MO 使用繁体，其他中文区域使用简体；最终回退到英文。
- 不再要求状态目录具有特定所有者或权限位才能使用。仍检查路径结构，并受操作系统访问权限约束。新建私有目录和文件使用 `0700` 和 `0600`，允许时会收紧已有存储项的权限。
- 根目录散文件在菜单、预检和补丁标题中统一显示为工作区相对路径，不再添加 `[root]` 前缀。
- 仅文件撤销的状态与重做资格分别保存。仅文件操作在清除日志前完成历史登记。采集失败或不完整时，可阻止撤销跨越受影响的轮次。

### 修复

- 分开记录中断状态和采集完整性。确认后重新核对对话位置，拒绝过期的跨轮预检摘要。

- 在将 Pi `edit` 认定为工具匹配前验证预期结果。无法验证的操作（包括缺少此证据的旧版编辑记录）按来源未知处理。
- 修复暂存删除后，磁盘上的同名忽略文件或其他被排除的替代文件可能进入历史的问题。
- 通过元数据检测被排除的同名未跟踪文件变化，同时识别已有目录内的新增、删除和重命名。发现缺口时不再误撤更早的轮次。
- 清除模式覆盖后若会继承 `direct`，必须再次确认；保存前复核继承值。
- 独立 `/tree` 导航和重启会话后保留文件已撤销状态，不再恢复已失效的重做记录。
- 跨会话复核记录权限。通过设置页快速关闭再开启，也会使其他进程正在进行的旧轮次采集失效。
- 创建文件中断后，恢复流程只清理经验证属于该事务的临时链接。无关硬链接和文件身份变化仍会阻止恢复。
- 首次恢复日志先暂存、同步和校验，再以不覆盖已有事务的方式发布。写入不完整时不再留下残缺的正式日志。
- 回退 Git 前核验分支切换目标。
- 拒绝与原撤销操作不兼容的重做参数，避免执行另一种操作。
- 避免父仓重复采集清单中已列出的嵌套 Git 子仓。

### 移除

- 移除 `shortCommands` 和撤销、重做、差异查看的长命令。扩展始终注册 `/undo`、`/redo`、`/diff`。
- 移除 `on`、`off`、`lang`、`language` 子命令。`/workspace-history` 现仅接受 `settings`、`status`、`recover`。

### 升级迁移

1. **切换版本前**，在原会话中检查未完成的恢复事务。备份工作区和状态目录，关闭旧会话。不要让租约机制不兼容的版本同时写入，也不要在事务日志含 `pendingLink` 时降级。
2. **更新快捷键和配置**，参见下表。本地覆盖优先于工作区设置。选择 `default` 可清除模式覆盖。
3. **核对实际设置**：执行 `/workspace-history status`，确认范围和权限，再选择有可恢复文件的轮次，运行 `/diff --undo` 和 `/undo --files-only --dry-run`。

| 旧配置或命令 | 现在的用法 |
| --- | --- |
| `observer` / `restore` / `legacy` | 分别改为 `readonly` / `review` / `direct`。`settings.json` 和 `config.json` 仍接受旧名。 |
| `shortCommands` | 删除此项。命令重名时 Pi 会为每个重名命令添加后缀，请按启动提示确认本扩展的命令名。 |
| `/workspace-history undo`、`/workspace-history redo`、`/workspace-history diff` | 分别改用 `/undo`、`/redo`、`/diff`。 |
| `/workspace-history on`、`/workspace-history off` | `/workspace-history settings` → 记录开关。跨会话切换请使用设置页，不要手动编辑配置来回开关。 |
| `/workspace-history lang`、`/workspace-history language` | `/workspace-history settings` → 语言。仅使用 print 时可在启动 Pi 前设置工作区默认值。 |

- **新增配置的默认值**：`fileRestore: true`、`undoDefault: "ask"`、`protectUserChanges: false`、`projects: []`。省略 `conversationRestore` 时继承 `treeRestore`；要独立控制对话撤销，请显式设置。`treeRestore` 和 `gitActions` 默认关闭，`untrackedFiles` 仍默认为 `"no"`。
- **历史兼容性**：缺少可信轮次锚点的旧记录仅可查看差异。已有 v2 日志向前续做，v3 按记录的应用或补偿阶段继续。参见[恢复事务与异常处理](README.zh.md#10-恢复事务与异常处理)。

### 文档

- 重构中英文 README，前置安装与首次撤销、重做示例，补充[命令参考](README.zh.md#5-命令参考)、[全部 23 项配置](README.zh.md#6-配置参考)及异常处理。
- 新增中文变更日志，扩充双语[隔离工作树设计提案](docs/worktree-backend.zh.md)。本次文档更新不启用新后端。

## 0.2.0

> [!NOTE]
> 本节保留提交 `88531a7` 所记录的历史行为。以下命令名和配置示例适用于当时的基线，不代表当前开发分支。复制示例前请先阅读[升级迁移](#升级迁移)。

### 影响兼容性的安全默认值

- 新安装默认使用 `mode: "observer"`、`untrackedFiles: "no"` 和 `shortCommands: false`。
- 默认只注册 `/workspace-history ...`。当时需要沿用旧行为的用户，须审查并显式设置：

  ```json
  {
    "workspaceHistoryForPi": {
      "mode": "legacy",
      "untrackedFiles": "all",
      "shortCommands": true
    }
  }
  ```

- 观察模式仍支持采集、查看差异和状态、预检，但禁止恢复、重做、中断续做、树联动和 Git 写入。
- 当时 `restore` 模式仅支持文件撤销与重做。先运行 `--dry-run`，再用 `--apply=<digest>` 传入预检摘要。执行时重新进行完整预检。

### 新增

- 完整的文件恢复清单，包含各操作的前后哈希与计划摘要。
- 按轮次记录未跟踪文件的采集策略。若原先存在且未采集的文件后来进入 Git 索引，无法证明安全时拒绝操作。
- `maxStateBytes` 对状态对象、配置、日志、事务日志、救援数据及替换余量进行逻辑记账。已接纳的事务和租约管理写入可暂时超额以便安全收尾，之后拒绝普通写入。
- 仅文件恢复模式采用 Journal v3，保留救援数据引用。失败时按相反顺序补偿，并精确核对目标状态。
- 使用真实 Pi 1.8 宿主验证旧版行为，以及从观察模式切换到恢复模式后的预检、应用和重做流程。
- `docs/worktree-backend.md` 定义未来隔离后端的实施条件。该版本未启用自动工作树后端。

### 恢复与兼容性

- v2 日志保留只能向前续做的恢复路径；v3 支持应用和补偿两个阶段。
- 显式恢复完成后清空重做项，不猜测中断前的撤销或重做意图。
- 在项目设置中撤销 `mode`、`treeRestore` 或 `gitActions` 所授予的权限后，已运行的会话会停止写入，直至重新加载。
- 多文件恢复和补偿都不保证原子性，仍需要独立备份。
