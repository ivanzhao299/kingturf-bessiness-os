# AGENTS.md

## 这是什么项目

金特夫 ERP 面向草坪外贸的 CRM、报价、订单、生产、发货和财务全链路。项目是纯 Web 的 pnpm monorepo。Vite 构建 TypeScript SPA，组件层使用 Preact，Node HTTP 入口逐域接入 Fastify 与 Zod，数据层为 PostgreSQL 17。生产站点为 erp.kingturf.cn。

## 硬性约束

- 仅沿 [架构分层](ARCHITECTURE.md#1-包分层与依赖方向现状干净-dag禁止破坏) 依赖。API 依赖 `packages/{config,database,domain,types}`，Web 依赖 UI，domain 依赖 types。禁止 packages 反向依赖 apps。新增依赖边先登记理由。横切逻辑走共享模块，禁止复制 DataScope 谓词、审计外发或幂等查询等逻辑。收敛记录见技术债 TD-DUP 组。
- 执行 [Harness 常驻契约](docs/design-docs/core-beliefs.md#竣工后的常驻契约)。重构行为守恒。先做护栏，行为变更和 bug 修复先登记台账并单独提交（R2）。新发现的问题登记台账（R4），存疑条目标「待核实」并保留（R5），优先内化，完整上报证据，每步保留回滚点。
- SQL 一律用 `$1..$n` 参数化，禁止拼接用户输入。业务 HTML 写入 `innerHTML` 前必须经 `sanitizeBusinessDocumentHtml`。保持 RBAC 默认拒绝、SQL 级 DataScope 和事务审计／领域事件 outbox。报价、订单等业务台账只追加修订，历史保持不可变。依据见 [ADR 索引](docs/index.md)。
- 认证保持不透明 token、scrypt 与服务端哈希存储，禁止引入 JWT 等新会话模型。沿用现有 Cookie、Origin 和 CSRF 校验链，见 [ADR-0003](docs/adr/0003-opaque-session-authentication.md)及 [S4 验收记录](docs/evidence/security-batch4-acceptance-2026-10-17.md)。
- 提交单一职责，使用 Conventional Commits。会话最后一次提交必须通过完整 `pnpm ci:local` 并标注 `[已测试]/[未测试]`。报告实际执行和完成情况。
- `prompt-history.txt` 只追加、不读取、不合并、不入库。记录格式见 [Harness §6.3](docs/exec-plans/completed/harness-2026-10-21.md#63-用户提示词记录prompt-historytxt)。
- 本地门禁用经过仓库 guard 的回环测试库。并行验证使用独占库和端口，生产库与共享开发数据禁止作为测试目标。按 [CI 隔离配方](docs/CI.md) 和 [本地 E2E 约束](docs/index.md)核对环境。
- 正式应用发布由 `.github/workflows/release.yml` 手动触发，按精确候选及控制提交、完整门禁、生产审批、串行锁、迁移前缀与批准后缀、不可变制品和健康／就绪／版本验证执行。数据恢复和历史退役另行授权。项目为纯 Web，使用提交 SHA 作发布标识，无 tag 或 GitHub Release 发版链路。详见 [CI](docs/CI.md)、[可靠性](docs/RELIABILITY.md) 与[生产契约](docs/deployment/PRODUCTION_PARK_HOST.md)。Harness 施工期间的远程推送、部署和 workflow 变更限制及历次授权保存在 [施工归档计划](docs/exec-plans/completed/harness-migration.md)。

## 开发环境与收尾

1. 开工先核对仓库、分支、HEAD、工作树登记及现有修改。优先复用适合的开发环境，避免重复创建工作树。并行会话修改重叠时，用独立工作树隔离并说明原因，禁止覆盖或混入其他会话更改。
2. 用锁定版本安装依赖、复用 pnpm 存储。禁止复制完整依赖目录及历史构建目录。登记任务新建的工作树、服务、独占目录与测试资源，记录所属会话、活动状态和路径。可回收缓存从登记工具分配的独占目录开始创建。
3. 验收证据独立留存，禁止混放在可回收目录。失败、中断、待验收和保留任务维持复现现场。正式发布包、回滚材料、源码和本地业务文件、主项目依赖、pnpm 存储、数据库及卷、密钥及配置受保护。
4. 离场前核对 Git 状态、资源归属、任务状态与证据位置。只回收已明确获准且复核通过的任务独占缓存。归属、使用或授权未确认时只报告。历史工作树另行裁定。`.local-acceptance` 继续按[原有手动规程](docs/local-acceptance-cleanup.md)处理，生产材料遵循发布 runbook。
5. 最终报告说明保留和回收的资源、空间核账、尚待复核事项及实际运行的门禁。入口、阈值和命令见[环境治理手册](docs/development-environment/governance.md)。
6. 新增的普通任务工作树放在位于主项目根目录的 `.worktrees/`，与 `tmp/` 产物分开。合并落地后按任务 ID 复查工作树和登记的临时产物，先归档证据，再从保留的工作树运行 `pnpm maintenance:closeout <任务ID>`。验收、回收授权和使用方释放情况分别核实；满足条件后按[工作树规程](docs/development-environment/worktree-management.md)收尾。未回收项记录路径、实测占用或未知、保留原因和下次复核条件。

## 子代理使用

子代理用于减少主代理的上下文负担，并行处理独立的探索或核验任务。仅当并行探索、上下文压缩或独立核验有明显收益时才派发；否则主代理直接处理。

适合派发的任务包括跨文件搜索、大量日志或文档读取、独立事实收集、代码审查和结果交叉验证。已知位置的小文件、即将修改的具体代码和必须完整理解的架构文档由主代理直接读取。

每个子任务应说明范围、问题和期望输出。代理应区分事实与推断，并在关键结论中提供 file:line、符号名或原文证据。报告“未找到”“不存在”等否定结论时，说明搜索范围和搜索式。

默认角色边界如下：scout 负责只读探索和事实收集，reviewer 负责深度分析、风险识别和候选方案，frontier 负责高歧义、高风险或冲突结论的升级判断。普通轻量单会话由主代理按授权修改和验证。正式多会话 SDLC 由主协调取舍、派发和只读裁定，实施与验证由独立执行者承担。受限子代理可按指派修改本地白名单文档、登记新工作树并做静态验证。外部动作须由另获授权的独立执行会话承担。

子代理不得读取、回显或提交 secrets、tokens、私钥或完整连接串；不得执行删除、重置、覆盖、部署、推送、发消息或其他外部写入操作。测试、构建和格式化可能产生文件，只有任务明确要求时才执行，并报告写入范围。

是否使用 follow-up、如何等待、是否升级模型和并发多少由主代理根据任务依赖、风险和收益决定。并发代理不得同时修改同一文件或共享生成目录；只读探索期间无需冻结整个工作区。

验证强度按风险和改动范围决定。报告已执行和未执行的检查；生产、部署、数据迁移和安全相关结论需要独立核验或明确说明阻塞项。

## 常用命令

- Node 24 和 pnpm 10.33.4。安装用 `corepack enable && pnpm install --frozen-lockfile`。
- 本地开发库用 `docker compose --env-file .env -f infra/docker/compose.yaml up -d --wait postgres && pnpm db:migrate`。先确认连接目标及独占范围。
- `pnpm dev` 默认启动 Web http://localhost:5173 和 API http://localhost:3000。
- `pnpm ci:local` 执行完整门禁，测试及覆盖率需要显式设置隔离的 `DATABASE_URL`。检查单项用 `pnpm test`、`pnpm lint`、`pnpm typecheck`、`pnpm format:check`、`pnpm build`。
- `pnpm e2e:p1` 运行 Playwright Chrome 单 worker。按照本地配方备好测试库和账号。
- `pnpm doc:lint` 校验文档链接，`pnpm structure:check` 核验文件 ≤800 行、完整函数 ≤200 行、嵌套 ≤5 层，保留精确存量豁免并落实 SQL 插值和路由门禁。安全与性能扫描用 `node scripts/analysis/audit-scan.mjs`，复杂度和重复度用 `node scripts/analysis/repo-metrics.mjs`。
- `pnpm maintenance:report` 快速预警，`pnpm maintenance:audit` 深度盘点，`pnpm maintenance:worktrees` 检查 Git 状态和合并基准，`pnpm maintenance:task` 登记任务，`pnpm maintenance:cleanup` 预览任务资源，`pnpm maintenance:test` 运行隔离测试。

## 工作方式与规范索引

正式多会话任务按[SDLC 多会话工作流](docs/development-environment/sdlc-multi-session-workflow.md)核对角色、准入、版本和交接，使用[工作包模板](docs/development-environment/sdlc-work-package-templates.md)。普通轻量任务继续遵守本文件现行约束。

Harness 施工于 2026-10-21 竣工，常驻契约继续执行。

- 新对话和子代理从本项目目录及对应任务工作树开展。审查分工与结果记在本项目，供主对话核对。改动前先读相关 docs，改动后同步受影响文档和 [docs/index.md](docs/index.md)。可公开的技术决策记录与适宜的脱敏索引在仓库留存。真实授权以可信原始来源、候选和实际接收为准，私有材料及可暴露真实位置的指针留在本机受控位置。
- 阶段和子批次独立提交，通过门禁后在对应的活动计划进度段记录证据与回滚点。Harness 各施工批次的旧 §7 已随[原计划](docs/exec-plans/completed/harness-migration.md)归档。新问题见[技术债台账](docs/exec-plans/tech-debt-tracker.md)。
- 边界与工程入口见[架构](ARCHITECTURE.md)、[核心信念](docs/design-docs/core-beliefs.md)、[门禁](docs/GATES.md)、[可靠性](docs/RELIABILITY.md)、[质量评分](docs/QUALITY_SCORE.md)与[归档的 Harness 规则](docs/exec-plans/completed/harness-2026-10-21.md)。ADR、工程规格、验收证据、任务档案见文档索引，保留其来源与归并决策 D4。
- UX 波次、U3 迁移与第 1–11 次发布见[原入口历史记录](docs/development-environment/agents-release-history.md)及[发布证据](docs/evidence/ux-wave-release-2026-11-24.md#17-第十一次发布-120d6fc2026-11-27北京时间)。后续正式发布按发布档案核实。
- Harness 历史门禁、浏览器验收及 S1–S4 裁决见[原入口检查点](docs/development-environment/agents-harness-checkpoints.md)与[归档施工计划](docs/exec-plans/completed/harness-migration.md)。原入口段落逐项定位见[迁移映射](docs/development-environment/agents-migration-map.md)。
