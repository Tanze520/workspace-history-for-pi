# workspace-history-for-pi

[English](README.md) | **中文**

在普通 Git 或 Android `repo` 工作区记录每个 agent run **观察到的**文件差异，供预览、撤销和重做。它不是备份，不知道某份改动由 agent、编辑器还是另一个 pi 进程写出。

## 安全默认值与命令

| 操作 | 行为 |
|---|---|
| `/workspace-history status` | 显示实际子仓、根文件白名单、存储位置、树联动是否开启及最近警告。 |
| `/diff [n]` | 预览当前分支倒数第 n 个含文件改动的记录；TUI 可滚动查看。 |
| `/undo` / `/redo` | 非 TUI 默认仅还原文件；TUI 展示当前真正可用的模式。redo 只在原来的分支起点有效，不重放 Git 动作。 |
| `/workspace-history undo [参数]`、`redo`、`diff [n]` | 同一组命令的固定命名空间。普通扩展重名时，pi 可能把裸命令编号为 `/undo:1` 等。 |
| `/workspace-history recover` | **显式续做**当前会话未完成的文件事务，不是回滚 Git。遇到无法解释的现场保留日志，勿反复重试。 |
| `/workspace-history on\|off`、`lang zh\|en` | 项目本地开关或语言；off 禁止新的采集/恢复，仍可 diff。不是停止其他 pi 进程的开关。 |

项目必须先被 pi 设为可信，否则扩展不启动 Git 或创建状态。默认 **不跟随 `/tree`，不执行 Git 回退**。普通文件撤销仍然会写工作树。默认不需要对话导航；切勿为了命令好看而把两个工作区恢复插件一起启用。

- 只有在**已知本插件是唯一树恢复者**时，才在可信项目中设置 `treeRestore: true`。pi 不能枚举所有只注册 hook 的插件；没有发现重名不等于独占。检测到已知竞争者时拒绝组合操作。即使本插件不写，其他插件仍可能在原生 `/tree` 时写文件。
- 非 TUI 显式请求 `/undo --with-conversation` 或 `--conv-only` 才导航，`--files-only` 不导航。选择 user 节点会落到其真实父节点（包括空根）；只有已核实本轮 ID、原分支起点和实际落点的组合操作才写文件。导航取消时，本扩展不写文件；导航已成功但文件后来冲突时，会报告部分完成。
- `gitActions` 是第二个独立开关。可选 Git 回退仅限可信、独占且有 UI 可确认的场景；在非 TUI 还须显式传 `--git`。无 UI 不自动批准。操作可能涉及本地分支、索引和工作树；当前自动 Git 路径只接受可核验的干净工作树，不执行强制 checkout，也不把旧救援副本当作安全授权。不确定前态、存在未确认的 Git 操作或无法安全完成的 checkout 时应停下人工核验。
- 同一工作区的另一个会话有未完成的文件恢复时，新的恢复会被拒绝。新输入或手动切换对话分支会使旧 redo 失效。

## 覆盖范围：以 noddy 为例

有 `.repo/project.list` 时选择清单内有效子仓；在子项目内只采集最深匹配项目，无清单则使用当前 Git 工作树。**在 repo 根启动不等于整个根都受保护。** 如需在根目录同时保护 `build_f136.sh`，在可信工作区根的 `.pi/settings.json` 中配置：

```json
{
  "workspaceHistoryForPi": {
    "rootFiles": ["build_f136.sh"],
    "treeRestore": false,
    "gitActions": false
  }
}
```

根文件是单独的**仅文件**快照，不对它们运行 Git，也**仅在从 repo 根目录启动 pi 时启用**，在子仓内启动则不启用。仅接受精确相对路径，不递归扫描根目录，不用通配符纳入归档或所有 `.bin`；不允许 Git 元数据、状态目录、跨界路径或和子仓重叠。白名单改变后不能用旧记录扩大恢复权限。子仓内默认包括未忽略的未跟踪文件；被 Git 忽略的内容不能当作已记录。清单中的项目不可用或清单变化时，不会只恢复其余项目；查看 `status`，确认范围有效后再重新加载。轮前与轮末之间发生的第三方修改无法从两张快照中识别，重要项目请使用独立工作树。

## 资源与存储

可信项目可配置 `enabled`、`language`、`log`、`untrackedFiles`、`maxConcurrency`（默认 8，最高 16）、`gitTimeoutMs`（每条 Git 命令默认 30000 ms），以及：

| 设置 | 默认 | 用途 |
|---|---:|---|
| `maxFileBytes` | 16 MiB | 被采集单文件上限 |
| `maxTurnBytes` / `maxPathsPerTurn` | 64 MiB / 4096 | 每轮采集预算 |
| `turnTimeoutMs` | 60000 ms | 轮前和轮末采集合计时间，不含 agent 执行时间 |
| `maxGitOutputBytes` | 16 MiB | 每个 Git 子进程的 stdout 与 stderr 合计上限 |
| `maxStoreBytes` | 512 MiB | 快照存储预算，非文件系统配额 |
| `retainSessions` | 3 | 历史会话保留数，不得据此认定活跃会话可删除 |

首工具等待轮前基线；结算还要读取候选、索引和对象。还会对已跟踪路径做元数据/属性检查，以识别权限或换行转换等差异，大索引即使无改动也有成本。并行 `git status` 的耗时不是整轮耗时。超额、缺失 Git 对象、I/O 错误或无法可靠读取时，**不发布完整轮次记录**，不会把读取失败当成“文件原先不存在”。仅有残留 `REBASE_HEAD` 不会产生可撤销轮次。diff 预览有独立限制：单文件前后内容合计 1 MiB、每次最多统计 256 个路径、补丁最多 256 KiB / 4000 行。预览截断不代表快照缺失。

状态位于工作区根的 `.agents/state/workspace-history-for-pi/` 或 `.pi/agent/state/workspace-history-for-pi/`。已有状态目录会沿用，后来新增 `.agents/` 不会切换位置；两处都已存在时会拒绝选择。首次创建状态时，已有 `.agents/` 则用前者，否则用后者。内容对象、会话历史和恢复日志可能含未提交的敏感文件。不要共享或提交状态目录。清理整个工作区，包括忽略文件，仍可能删除唯一的历史副本。

文件恢复先预检，逐项替换并记账，失败后保留现场；**不是整个工作区的原子事务**。锁只能协调配合的进程，不能阻止 IDE 保存，也不能跨进程证明编辑归属。要求绝不覆盖别人保存的文件时，仅做 diff 或用独立工作树。

存储要求使用支持 Node 内置 SQLite 文件锁的本地文件系统。POSIX 上状态目录祖先若可被其他用户/组写入，扩展将拒绝初始化，而不会擅自改权限。`maxStoreBytes` 只约束共享对象池；历史和动作日志另有限额，旧版救援副本和文件系统开销不在这个数内。

**离线维护：** 先关闭所有会话，再运行 `node scripts/maintenance.ts gc /工作区绝对根目录` 回收无引用对象。活跃会话、归属不明或损坏的状态会阻止回收。尾行损坏时，用 `node scripts/maintenance.ts inspect-tail 根目录 会话ID` 核对有效记录数和摘要，不打印提示词或文件内容。人工核实后才执行 `repair-tail 根目录 会话ID 摘要`，先保存原件再保留有效前缀。崩溃后明确确认旧进程已退出，可用 `release-crashed-lease 根目录 会话ID` 核对并释放遗留会话标记（无法夺取活锁）；清理中断用 `resume-prune 根目录`。不要为消除报错直接删除租约或日志。

## 从旧版升级

先关闭旧版 pi 会话并备份状态目录。不要让不持有租约的旧版和新版同时写入。同一分支里的旧记录若没有已验证的轮次锚点，可以用 `/diff` 查看，但不能自动撤销或重做，**包括仅文件模式**。

未完成的 `restore-journal.json` 属于原会话；核对工作树后，在原会话里显式运行 `/workspace-history recover`。工作区级的 `git-intent.json` 是另一份日志，表示 Git 回退可能只执行了一部分，可能阻止后续写入、清理及启动。保留日志并人工检查实际的引用、索引和文件；`recover` 不会清除或重放 Git 意图。

## 试用与安装

需要 Git 和 Node ≥ 22.19。真实宿主验收使用 pi 1.8.0，其他版本不能仅凭版本号视为已验收。先在可丢弃的仓库中试用，不改日常 pi 配置：

```sh
cd /path/to/disposable-workspace
trial_agent_dir=$(mktemp -d)
PI_CODING_AGENT_DIR="$trial_agent_dir" pi --no-extensions -e /absolute/path/to/workspace-history-for-pi/extensions/index.ts
```

只授信你准备测试的临时项目。试用通过后，可用 `pi install /absolute/path/to/workspace-history-for-pi` 从本地安装，或用 `pi install git:github.com/Tanze520/workspace-history-for-pi` 从 GitHub 安装。一个工作区只启用一个负责恢复文件的扩展。

## 验收

在扩展源码目录安装开发依赖后，再运行类型检查和发布验收：

```sh
npm install
npm test
npm run typecheck
PI_TEST_HOST_ROOT=/path/to/pi-coding-agent npm run verify:release
node scripts/probe.ts /path/to/workspace
```

`verify:release` 是 POSIX 参考发布门槛：类型检查失败、跳过任何测试或关键验收未运行均返回非零。完整验收包含本机真实 pi 1.8.0 SDK（可用 `PI_TEST_HOST_ROOT` 指向其安装包目录）、真实分支 ID / 文件字节、真实终端列宽、双进程互斥，以及临时目录中的磁盘错误注入；缺少宿主而跳过的测试不算通过该项。勿在日常工作区试跑故障恢复。
