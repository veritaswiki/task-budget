# task-budget（中文指南）

面向 AI 编程代理（Agent Harness）的确定性墙钟时间预算、区间感知防空转熔断与紧凑实时状态跟踪工具。

[English README](./README.md) · [安全与信任边界](./SECURITY.md) · [宿主能力矩阵](./docs/harness-matrix.md)

## 核心特性

- **双锁熔断状态机**：`timeLocked`（超过 `max` 后永久锁定只读探索直至回合结束）与可恢复 `readonlyLock`（真实写盘后自动恢复，单回合最多恢复 3 次）严格分离；熔断期间持续放行写入、汇报、重型构建/测试及最多 2 次轻量 `git` 收尾核对。
- **区间感知文件读防误杀**：对结构化文件读取按行区间 `coveredSpans` 计算真实重叠率与有效新增行数，避免合法分段阅读大文件被误判为重复读；写入时按文件 `writeEpoch` 精准失效，单目标无管道 Shell 读归入独立 `opaqueReads`。
- **实时线程卡片状态（Amp）**：在活跃钩子窗口内通过 `set_thread_status` 更新严格 `<= 7 words` 进度（模型/思考档位、预算进度、只读/重复读计数及 `[SPIN]` / `[OVER]` / `[BREAK]` / `✓` 状态标记），默认 20s 节流、跃迁即时冲刷、失败不绕过节流、无预算纯对话零多余 RPC。
- **中英文原生双语支持**：公开仓默认 `profile: "strict-if-explicit"` 与 `locale: "en"`；预算指令与自然语言区间原生支持中英文，支持通过个人配置设为 `locale: "auto"`（按提示词语言自动切换）或 `"zh"`。
- **可信逃生边界**：彻底移除提示词与 Shell 文本内联禁用绕过；仅接受宿主进程环境变量 `TASK_BUDGET_DISABLE=1`、私有 `0600` 用户配置以及 Amp 人类命令面板（`task-budget:disable-thread`、`task-budget:reset-readonly-lock`），并写入本地 `0600` 审计日志。

## 个人高防御配置（`~/.config/task-budget/config.json`）

如需保留始终生效的防空转熔断（`strict`）与中英文自适应文案（`auto`），可复制模板并设 `0600` 权限：

```bash
mkdir -p ~/.config/task-budget && chmod 700 ~/.config/task-budget
cp examples/personal-strict.config.json ~/.config/task-budget/config.json
chmod 600 ~/.config/task-budget/config.json
```

### 受信任宿主环境变量覆盖（临时沙箱 / Amp Orb / CI）

在磁盘上不存在 `~/.config/task-budget/config.json` 的临时环境（如云沙箱、Amp Orb 或 CI Runner）中，可通过受信任宿主进程环境变量配置运行时选项：

| 环境变量 | 允许值 | 说明 |
|---|---|---|
| `TASK_BUDGET_PROFILE` | `observe`、`strict-if-explicit`、`strict` | 去空白转小写；非法值静默忽略 |
| `TASK_BUDGET_LOCALE` | `en`、`zh`、`auto` | 去空白转小写；非法值静默忽略 |
| `TASK_BUDGET_STORAGE_FAILURE_POLICY` | `warn-allow`、`deny-readonly` | 去空白转小写；非法值静默忽略 |
| `TASK_BUDGET_MODEL_ALIASES` | JSON 对象（如 `{"openai/gpt-5":"GPT5"}`）或逗号分隔 `key=value` | 键值去空白、别名上限 16 字符；非法输入静默忽略 |
| `TASK_BUDGET_DEFAULT_MAX_READONLY` | 正整数（默认 `40`） | 覆盖 `defaultMaxReadonly`；空值、零、负数或非整数静默忽略 |
| `TASK_BUDGET_DEFAULT_MAX_SAME_FILE_READS` | 正整数（默认 `6`） | 覆盖 `defaultMaxSameFileReads`；空值、零、负数或非整数静默忽略 |
| `TASK_BUDGET_READONLY_TASK_MAX_READONLY` | 正整数（默认 `80`） | 覆盖 `readonlyTaskMaxReadonly`；空值、零、负数或非整数静默忽略 |
| `TASK_BUDGET_READONLY_TASK_MAX_SAME_FILE_READS` | 正整数（默认 `12`） | 覆盖 `readonlyTaskMaxSameFileReads`；空值、零、负数或非整数静默忽略 |
| `TASK_BUDGET_MAX_READONLY_RECOVERIES` | 正整数（默认 `3`） | 覆盖 `maxReadonlyRecoveries`；空值、零、负数或非整数静默忽略 |

配置优先级（从低到高）：磁盘文件（`~/.config/task-budget/config.json`）< 宿主配置（`amp.configuration`）< 受信任宿主环境变量（`modelAliases` 按同优先级浅合并）。上述变量仅从受信任宿主进程 `process.env` 读取，绝不从提示词、Shell 命令文本或仓库 `.env` 文件解析。

## 构建与安全同步到 Amp 插件目录

```bash
bun run check
bun run build
./scripts/sync-amp-plugin.sh --target /path/to/plugins/task-budget          # 默认 --dry-run
./scripts/sync-amp-plugin.sh --target /path/to/plugins/task-budget --apply  # 备份并原子替换
./scripts/sync-amp-plugin.sh --target /path/to/plugins/task-budget --rollback
```

构建后可在 Node.js 20+ 中直接按 ESM 导入 `dist/` 产物（对应 `package.json` 的 `./core`、`./format`、`./storage`、`./amp` 导出）。
