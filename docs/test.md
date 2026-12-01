# 软件测试文档 · 接力 Relay

> 版本：v1.1.1（2026-12-01，产品 v1.1.1；导入预览/脱敏规则/Typed Handoff/跨工作区/验收门升级后）
> 状态：自动化基线已定稿；手工验收与性能/可访问性记录按 §6/§7 继续补充。
> 依据：《软件需求规约》v1.0（2026-11-20 冻结）、《软件设计模型》v1.0、《实现补充说明-技术选型》v1.0。

## 1 引言

### 1.1 编写目的

本文档定义接力 Relay 的测试环境、策略、用例、当前基线结果与后续计划，作为 1 月 8 日提交的"测试"文档基础，并为需求追踪与验收提供证据。

### 1.2 测试范围

覆盖 SRS 的 FR-01～FR-31（P0 重点）、NFR-01～NFR-10，以及附录 B 的 B-01～B-14 验收场景。不覆盖：云端多用户、ACP/MCP/A2A 协议实现、agent 运行时控制。

### 1.3 参考

- 《软件需求规约》v1.0：功能需求、非功能需求、附录 B 验收场景。
- 《软件设计模型》v1.0：分层、类、接口、数据设计、不变量。
- 《实现补充说明-技术选型》v1.0：技术选型与设计对应。

## 2 测试环境

| 项 | 配置 |
|---|---|
| 操作系统 | Ubuntu 22.04.5 LTS（x64，开发机；另有 GitHub Actions 原生 runner） |
| 运行时 | Node v24.15（开发机）；Electron 45.4.1 内置 Node 24.22（桌面） |
| 数据库 | `node:sqlite`（WAL、busy_timeout 5000） |
| 测试框架 | `node:test`（`npm test`）；无第三方测试依赖 |
| 构建 | esbuild + electron-builder；CI：test → 三平台打包 → Linux xvfb smoke |
| 数据 | 合成夹具 + 本机真实 Qoder 会话（脱敏入库） |

## 3 测试策略

| 层级 | 方法 | 目的 |
|---|---|---|
| 单元 | `node:test` 对适配器、脱敏、受管块、任务建议等直接断言 | 规则与边界正确 |
| 集成 | HTTP API + 临时 SQLite 的端到端用例 | 导入→审核→交接→claim 主链路 |
| 手工验收 | 按 SRS 附录 B 逐条走查并记录截图 | 用户视角可用性 |
| 非功能 | 基准脚本、隐私扫描、安全用例、可访问性走查 | NFR 证据 |
| 打包 | CI Linux smoke（xvfb + `RELAY_SMOKE=1`） | 便携包可启动 |

## 4 基线结果（2026-12-01）

### 4.1 自动化测试

```text
$ npm test
ℹ tests 39  ℹ pass 39  ℹ fail 0  ℹ duration_ms ~1709
```

| 测试文件 | 覆盖点 |
|---|---|
| `adapter.test.ts` | Qoder 块类型、工具调用、编辑、坏行隔离 |
| `adapters-more.test.ts` | Roo、Codex、Gemini、DeepSeek Harness、真实 Claude、通用 JSONL、Cline、Aider、probe、catalog |
| `antigravity.test.ts` | 摘要适配：workspace URI、纳秒时间戳 |
| `api.test.ts` | HTTP API：demo、inbox（含 agent 标签/冲突）、批量审核/合并、dossier/versions/manual、task/task-context/task-continue、handoff/claim/ack/outcome（claimOrigin/文件哈希）、简报字段选择/交接 JSON/typed handoff、stats 时间范围、overview/agents、redaction/watch、project-profile、evidence、audit |
| `handoff.test.ts` | 受管块保留用户内容、幂等、冲突、claim-once、长简报裁剪、任务会话范围、编辑预算/受管块标记、简报字段选择 |
| `handoff-receipt.test.ts` | 预览不落盘、编辑简报、Written→Claimed→Acknowledged→Outcome |
| `job-manager.test.ts` | 导入任务创建/进度/取消/保留策略 |
| `import-job.test.ts` | 取消后补齐提取/认领；HTTP job 生命周期；导入预览不写库 |
| `pipeline.test.ts` | 导入、提取、统计、重复导入幂等、按 cwd 路由、预览去重 |
| `project-profile.test.ts` | 项目画像：lockfile、scripts、框架、目录、CI、规则文件 |
| `projection.test.ts` | 10 个项目规则文件、保留用户内容、幂等 |
| `redactor.test.ts` | 密钥、邮箱、家目录、代理凭据、私钥、密码、AWS、Mongo、Windows 路径；规则开关/自定义词 |
| `review.test.ts` | 接受升版、回滚、忽略、版本 diff、标点/大小写归一化 |
| `taskboard.test.ts` | 任务建议、关联、状态流转、claim 自动 owner |
| `weak-signal.test.ts` | 跨会话重复命令 → behavior 弱信号（证据 ≥2）；有纠偏会话不升级；否定句"不要用 pnpm，改成 npm"不产生肯定候选 |
| `determinism.test.ts` | 重复提取的候选集合与事件数一致 |

### 4.2 覆盖说明

- 主链路（导入→脱敏→提取→审核→档案版本→任务→交接→claim→统计）均有自动化或集成覆盖；U1 的预览/编辑/确认/回执、简报字段选择/交接 JSON 导出、A2 的版本 diff/回滚、会话总览/启动命令、多 agent 任务上下文/继续任务 API、导入任务进度/取消、导入预览、脱敏规则、批量审核/合并、统计时间范围、跨工作区总览、Agent 用量、Typed Handoff、三步引导、任务待验收列有专门断言或手工验证。
- UI 交互未做浏览器自动化；以手工验收 + Linux smoke 补充。
- 性能与可访问性尚未实测，见 §7。

### 4.3 审计证据

- **证据回放**：候选 → `GET /api/evidence?eventIds=` → 事件 + provenance（agent/文件/行号/时间）；纠正事件保留原始 prompt 的来源行。
- **审计时间线**：`GET /api/audit?workspaceId=` 汇总候选采纳/冲突、档案版本/回滚/人工录入、交接 Written/Claimed/Acknowledged/Outcome。
- **项目画像**：`GET /api/project-profile?workspaceId=` 只读扫描 lockfile、scripts、框架、目录、CI、规则文件；不读取凭据。
- **工作区文件**：`GET /api/workspace-files?workspaceId=` 只读 AGENTS/CLAUDE/HANDOFF/GEMINI/CONVENTIONS，解析受管块。
- **弱信号**：跨会话重复/未纠正 → `signal=behavior` 候选，UI 标注"弱信号"，必须人工确认；有纠偏的会话不升级。
- **交接真实性**：claim 区分 `auto/manual`；写入记录文件 `beforeHash/afterHash`；回滚生成新版本；Outcome 仅允许从 Acknowledged 进入。
- **确定性**：`determinism.test.ts` 断言重复提取的候选集合与事件数一致；`pipeline.test.ts` 断言重复导入幂等。

## 5 需求追踪矩阵（FR-01～FR-31）

| FR | 测试类型 | 当前证据 | 状态 |
|---|---|---|---|
| FR-01 工作区 | 集成 | `api.test.ts` 注册/路由/删除；`/api/watch` 暂停；`/api/import/jobs` 重扫 | ✅ |
| FR-02 适配器框架 | 单元 | `adapter.test.ts`、`adapters-more.test.ts` | ✅ |
| FR-03 Qoder | 单元 | `adapter.test.ts` | ✅ |
| FR-04 Antigravity | 单元 | `antigravity.test.ts` | ✅ |
| FR-05 Claude 夹具 | 单元 | `adapter.test.ts` | ✅ |
| FR-06 事件模型/增量 | 集成 | `pipeline.test.ts` 幂等 | ✅ |
| FR-07 脱敏/预览 | 单元+集成 | `redactor.test.ts` 规则/自定义词；`/api/import/preview` 无写库预览；UI 预览面板 | ✅ |
| FR-08 时间线/证据 | 手工 | 会话库、agent/标题筛选、抽屉、7/30/90/全部时间范围；跨工作区最近会话 | ✅ |
| FR-09 纠偏提取 | 单元+评估 | 规则夹具 + `pipeline.test.ts`；`npm run eval` 夹具基线 11/11；真实会话标注集待补 | ⚠️ |
| FR-10 习惯候选 | 单元+评估 | 提取 + 归一化去重 + 项目画像 + 跨会话弱信号；夹具基线 11/11；真实标注集待补 | ⚠️ |
| FR-11 环境事实 | 单元 | 提取 + 交接"环境"节 + 项目画像 | ✅ |
| FR-12 任务状态 | 单元 | 任务字段与任务建议可用；未从会话自动提取状态 | ⚠️ |
| FR-13 候选审核 | 集成 | `review.test.ts` 接受/改写/忽略；`api.test.ts` 类别/置信度/来源筛选、批量审核、合并；审计时间线；冲突箱 | ✅ |
| FR-14 档案版本 | 集成 | `review.test.ts` 升版/回滚（新版本）/版本 diff；档案页版本历史；手动录入 | ✅ |
| FR-15 交接简报 | 集成 | `handoff.test.ts` 预算/字段选择；预览/编辑/确认写入；UI 必选固定、可选勾选 | ✅ |
| FR-16 写入与注入 | 集成 | `handoff.test.ts`、`projection.test.ts`、`handoff-receipt.test.ts`；diff/确认/幂等/冲突/文件哈希；`/api/handoff/export` 交接 JSON（含档案版本/候选证据/会话） | ✅ |
| FR-17 claim（P1） | 集成 | `handoff.test.ts`、`handoff-receipt.test.ts`；claim-once + 自动/人工 claimOrigin + Ack/Outcome（Ack 后才能 Outcome） | ✅ |
| FR-18 统计 | 集成 | `api.test.ts` stats 7 天/全部；UI 7/30/90/全部切换 | ✅ |
| FR-19 触发（P1） | 集成 | watcher 自动导入 | ⚠️ P1 |
| FR-20 数据管理 | 集成 | 删除级联/脱敏导出/数据目录/打开目录；脱敏规则开关/自定义词/试运行；重扫与暂停监听 | ✅ |
| FR-21 台账 | 单元 | catalog 测试 + 台账视图 | ✅ |
| FR-22 资产（P1） | — | 未实现 | ❌ P1 |
| FR-23 任务/派工 | 集成 | `taskboard.test.ts` + `api.test.ts` 的 task-context/task-continue；Typed Handoff；兼容矩阵注入待补 | ⚠️ |
| FR-24 hooks（P1） | — | 未实现 | ❌ P1 |
| FR-25 搜索（P1） | 集成 | `/api/search` + 头部搜索 | ✅ |
| FR-26 引导 | 手工 | 三步引导卡（注册/导入/审核）、隐藏与重开；demo + 空状态 | ✅ |
| FR-27 进度/取消 | 单元+手工 | `job-manager.test.ts`；`POST /api/import/jobs`、`GET /api/import/job`、`POST /api/import/job/cancel`；UI 进度条/取消；实测取消后保留已导入 1/4 来源 | ✅ |
| FR-28 会话-任务 | 集成 | `taskboard.test.ts` | ✅ |
| FR-29 撤销（P1） | 集成 | 回滚/备份；恢复 UI 待补 | ⚠️ P1 |
| FR-30 跨工作区（P1） | 集成 | `/api/overview` 跨工作区统计/最近会话；UI 跨工作区总览；`api.test.ts` | ✅ |
| FR-31 启动命令 | 集成 | `/api/launch-command`（启动/恢复）、`/api/task-continue`、Electron 打开工作区 | ✅ |

## 6 手工验收计划（SRS 附录 B）

| 编号 | 场景 | 步骤要点 | 预期 | 基线状态 |
|---|---|---|---|---|
| B-01 | 首次注册并导入 | 注册工作区 → 自动/手动导入 | 5 分钟内看到时间线与候选 | ✅ 可跑通 |
| B-02 | 接受两条候选生成 v2 | 收件箱接受 → 档案版本 | diff 正确、可导出 | ✅ 自动化覆盖 |
| B-03 | 生成并写入交接 | 任务 → 目标 agent → 预览 → 编辑 → 确认写入 → 回执 | diff 正确、幂等、冲突提示 | ✅ |
| B-04 | 新会话自动 Claim | 导入新会话 → claim | Claimed 或手工认领 | ✅ 自动化覆盖 |
| B-05 | 30 天统计 | 概览 KPI / 时间范围 | 与事件库一致 | ✅ 已支持 7/30/90/全部 |
| B-06 | 损坏行 | 导入含坏行日志 | 跳过并记录，其余正常 | ✅ 自动化覆盖 |
| B-07 | 受管块被改 | 手工修改块内内容 → 写入 | 冲突提示，不覆盖 | ✅ 自动化覆盖 |
| B-08 | 文件被占用 | 写入时占用目标文件 | 失败保留原文件，可重试 | ⚠️ UI 重试待补 |
| B-09 | 证据源被删除 | 删除源日志 → 查看候选 | 标记证据失效 | ⚠️ 待手工验证 |
| B-10 | 重复导入 | 同一会话导入两次 | 不产生重复事件 | ✅ 自动化覆盖 |
| B-11 | 100MB 扫描 ≤15s | 基准 | ≤15s | ⚠️ 待测 |
| B-12 | 增量 ≤2s | 基准 | ≤2s | ⚠️ 待测 |
| B-13 | 脱敏导出 | 含密钥日志 → 导出 | 不含密钥/邮箱/路径 | ✅ |
| B-14 | 删除项目 | 删除工作区 → 查询 | 相关数据清除 | ✅ |

## 7 非功能测试计划

| NFR | 方法 | 通过条件 |
|---|---|---|
| NFR-01 性能 | 合成 100MB JSONL + 真实 Qoder 数据，记录首次/增量扫描耗时；环境写清 | 首次 ≤15s、增量 ≤2s；否则在报告中说明 |
| NFR-06 隐私 | 含密钥/邮箱夹具导入后查库；导出 JSON 扫描；断网运行；检查不读取 agent 凭据/配置文件、不扫描进程 | 不含敏感信息；无外部网络请求；无默认遥测 |
| NFR-09 安全 | 注入内容分隔、控制字符剥离、不自动执行；长简报包裹检查 | 不可信内容被隔离；无自动执行 |
| NFR-10 可访问性 | 键盘走查、焦点可见、对比度抽查 | 关键操作不依赖鼠标；对比度达标 |

## 8 缺陷与已知限制

| 编号 | 描述 | 影响 | 计划 |
|---|---|---|---|
| D-01 | ~~交接写入无预览/diff 确认~~ | 已修复（U1）：预览/编辑/确认/回执 | ✅ |
| D-02 | ~~档案版本无 diff/回滚 API/UI~~ | 已修复（A2）：版本 diff/回滚（新版本）/手动录入 | ✅ |
| D-03 | ~~无按项目删除/导出/数据目录入口~~ | 已修复（FR-20）：删除/导出/目录/脱敏规则/重扫/暂停监听 | ✅ |
| D-04 | ~~打开工作区目录未实现~~ | 已修复（FR-31）：Electron `shell.openPath` | ✅ |
| D-05 | ~~无三步引导~~ | 已修复（FR-26）：三步引导卡，可隐藏/重开 | ✅ |
| D-06 | ~~无批量审核/合并~~ | 已修复（FR-13）：批量采纳/忽略（二次确认）、合并入指定档案条目 | ✅ |
| D-07 | ~~导入预览未实现~~ | 已修复（FR-07）：导入预览显示会话/事件/脱敏命中，不写库 | ✅ |
| D-08 | 单文件多 sessionId 未切分 | 解析限制 | ROADMAP |
| D-09 | Cursor 仅 hooks；Devin 云端-only | 支持边界 | 文档声明 |
| D-10 | macOS 未签名；Windows 仅 CI 验证 | 分发限制 | 提交说明披露 |

## 9 后续更新计划

1. 软件升级完成后，重新执行 `npm test` 并更新 §4 结果（v1.1.1 为 39/39）。
2. 按 §6 完成 B-01～B-14 手工验收，补截图/录屏。
3. 完成 §7 的性能、隐私、安全与可访问性记录。
4. 更新 §5 状态与 §8 缺陷；生成 `软件测试文档-接力-v1.1.docx/.pdf`。
