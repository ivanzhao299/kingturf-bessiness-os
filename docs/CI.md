# CI 配置决定

## 全系统 MVP 的质量与发布入口

### 受保护主线原生证明支持的 PR 增量覆盖率

仅同一仓库、目标 main 的真实 PR 合并树，且精确 base 父提交已有平台验证成功的原生完整质量 run，才允许对闭包未变的覆盖率包复用历史原始报告。历史报告保留原 run/attempt、raw SHA、源码闭包及环境指纹，明确标记 historical-native/reused，当前真实执行包另标 current-executed；必需的本次 PR 证明 artifact 上传失败阻断质量通过。证明以 24 小时为上限，GitHub 私有制品保留 2 天；不信 PR 自报。任何缺失、失配、共享/锁/CI/迁移或其它未识别变更均走原完整覆盖率。当前 full productionInventory、整体/领域/仓储阈值及冻结基线重新计算，原岗位旅程选路和 M0/合并汇总不变。

本地提交 pnpm ci:local、main push、手动 CI、正式发布及恢复链保持原七包完整原生覆盖率与同次制作/验收、迁移/安全/发布门禁。仅上述 PR quality 能条件化覆盖率的包执行步骤，原 15 步全部仍运行；不得把历史复用称本次原生执行通过。不调整正式发布安全、备份及权限。先经发布协调者精确审查后才启用。

| 入口                   | 检查内容                                                                                                                                                                         | 放行条件                                                                                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR、main 推送与手动 CI | `quality` 在 PostgreSQL 17 上运行 `pnpm ci:local`。选择器按实际变更域从清单选岗位链。M0 使用合成管理员和只读账号；分批业务链取同一套锁定版本浏览器，在隔离库运行桌面和手机流程。 | 汇总检查核对受测提交、必需任务结论和旅程选择结果。受影响业务缺已启用的验收、报告缺失、任务跳过或失败均阻止通过。                                                                 |
| 手动应用发布           | 选择 main 历史中的候选 B，固定本次工作流控制版本 C。构建 API/Web 制品后，运行 M0、按视口分开的全套旅程和恢复材料核验，从已验证的 Web OCI 导出应用静态文件清单。                  | 发布需有同次运行、同一候选和同一对 OCI 摘要的 7 × 2 项业务结果、兼容恢复版 R 的实测材料、本次人工授权及发布锁。独立 runner 校验公开端点与 Web 文件，回执绑定清单和公网证据摘要。 |
| 数据迁移               | 从当前生产注册表识别已执行前缀，按候选源码与制品逐条比对，只执行批准的后缀。                                                                                                     | 迁移完成必须达到 `FULLY_MATCHED`。部署人员从本次清单读取条数；下文历史版本的计数只适用于相应发布。                                                                               |

新测试按“真实岗位操作 → API 命令 → PostgreSQL 凭证/台账 → 下游岗位回读”取证。旧用例保留仍适用的不变量，功能替换时登记等价风险和新证据。分批启用依据、独立预期与生产放行口径见[分阶段实施方案](tasks/all-modules-mvp-implementation-2026-12-02.md#ci-实施与发布放行)。实现和运行进度见[实施与验收记录](evidence/all-modules-mvp-delivery-2026-12-02.md)、[旅程清单](../scripts/mvp-journey/manifest.json)、[质量工作流](../.github/workflows/ci.yml)和[发布工作流](../.github/workflows/release.yml)。

2026-12-04 负责人裁定维持人工放行，GitHub 强制规则和 `production` 环境审核人保持未启用。合并前由发布协调人在 PR 的最新测试合并树上核对 `quality` 和 `Required merged-tree quality and journey summary` 均成功，记录受测树、检查运行和人工放行。基线前移时重新核验。部署由受控 main 启动 `release.yml`，另记录本次人工授权。后续精确制品和迁移能力按[后续实施与上线方案](tasks/all-modules-mvp-post-release-plan-2026-12-03.md)审查实施。

2026-11-19（A-F1）发布入口为 `recover-application-images.yml`，适用于登记完全匹配的 74 条迁移版本。原 `deploy-production.yml` 已在 A-F1 删除，以下旧部署盘点保留作历史记录。当前入口保留精确候选与固定控制 SHA、完整 `ci:local`、逐次人工授权和并发锁，并核对已批准的 OCI 字节传输、实际 API/Web 启动、只读登记全等、联合恢复演练和运行身份。详见[当前生产契约](deployment/PRODUCTION_PARK_HOST.md)。

Harness 施工已归档；本项目是纯 Web monorepo，非 Tauri，不生成桌面打包或 Release 流水线。源码质量链的本地入口为 `pnpm ci:local`。其中的 `pnpm typecheck` 检查应用、共享包和 Playwright 套件，以在浏览器运行前发现夹具与交接字段的类型错误。

> 依据已归档的 `docs/exec-plans/completed/harness-2026-10-21.md`（原 `docs/HARNESS-RULES.md`）§3（框架识别与条件式 CI）与附录 C 模板建立。
> 本文档记录框架判定结论、现有 CI 盘点与后续 CI 相关决策，长期保留（§14.3）。

### 账号自助浏览器专项

账号自助的 PR 入口复用选路矩阵。登录与凭据、个人资料、账号菜单、身份/员工状态、受影响的共享表单和相关测试设施进入 `account-self-service`。文档专改沿用 M0。每个被选中的账号专项用两个独立 PostgreSQL 库完成桌面与移动各五个场景。原始报告、每视口绑定及聚合按运行和尝试保存。合并汇总下载本次尝试的证据并复算。需要重试时两档和汇总应成套执行。

正式候选使用同一对获批 OCI 分别运行账号专项。在生产 SSH 之前复核原报告、绑定与聚合。回执记录账号专项的 10 个场景及报告摘要。T1–T7 保持 14 个场景，J04 保持 2 个场景，现有兼容恢复、用户授权、生产锁及写闸机制照常执行。 [账号自助实施方案](tasks/account-governance-next-stage-2026-12-06.md)

## 1. 框架判定

- **判定结果：其他类型（纯 Web 的 pnpm + TypeScript monorepo，非 Tauri / 非桌面应用）**
- **判定日期：2026-10-12**（基线 commit `779dea3`）
- **判定证据**（按 §3.2 机械判定表逐项核对）：

| 检查项                                                           | 结果   | 证据                                                                                  |
| ---------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------- |
| `src-tauri/tauri.conf.json` 存在                                 | 不命中 | 仓库根无 `src-tauri/` 目录（`ls src-tauri` → No such file or directory）              |
| `src-tauri/Cargo.toml` 依赖含 `tauri`                            | 不命中 | 全仓 `find -name 'Cargo.toml'`、`find -name '*.rs'` 零命中                            |
| 任意 `package.json` 依赖含 `@tauri-apps/cli` / `@tauri-apps/api` | 不命中 | 根及全部 8 个子包 `package.json` 与 `pnpm-lock.yaml` 大小写不敏感 grep `tauri` 零命中 |

- **框架判定时的技术栈快照**：
  - 前端 `apps/web`：Vite 7.3.6 构建的**无框架（vanilla TypeScript）SPA**，原生 DOM 操作，零 UI 库依赖
  - 后端 `apps/api`：Node.js 24 原生 `node:http` 服务器（`apps/api/src/server.ts`），无 express/fastify
  - 数据层：PostgreSQL 17 + 原生 `pg` 8.22.0 + 74 个手写 SQL 迁移（`packages/database/migrations/`）
  - 共享包：`packages/{types,domain,config,database,ui,testing}`
  - 运行时依赖合计仅 `pg` 一个外部包

## 2. 原有 CI 盘点（历史快照）

| 文件                                      | 触发条件                                                | 覆盖平台         | 是否自动发布     | 备注                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------- | ---------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/ci.yml`                | `pull_request` + `push`（仅 main）+ `workflow_dispatch` | 仅 ubuntu-latest | 否               | `quality` 使用隔离 PostgreSQL 17 运行完整 `pnpm ci:local`，上限 45 分钟。另有 M0、按改动选择的业务旅程和合并树汇总。权限为 contents:read                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `.github/workflows/deploy-production.yml` | **仅 `workflow_dispatch`**（必填输入 `commit_sha`）     | 仅 ubuntu-latest | **否（纯手动）** | 三段式：`validate`（SHA 守卫）→ `verify`（对指定 SHA 跑 lint/typecheck/test/build，带 PG service）→ `deploy`（`environment: production`，SSH 到新加坡主机，pg_dump 恢复点 → rsync → nginx 配置校验（sha256 比对）→ **受控迁移阶段（Phase 12C：`release_orchestrator.py` 证据门禁 + 严格前缀分类 + 仅批准后缀 + `FULLY_MATCHED` 校验，任何证据缺失在触碰容器前 fail-closed）** → `docker compose -f infra/docker/compose.production.yaml up -d --build`（单次执行，失败仅诊断不自动重试）→ `/health` `/ready` `/version` 探针，version 必须等于 commit_sha） |

**审计结论**（阶段 1 只审计、不改动）：

- 现有 CI **有效且未腐烂**：`ci.yml` 执行的 `pnpm ci:local` 与根 `package.json:29` 的脚本一致，且可在本地一条命令复现（install → format:check → frontend-capabilities → database guard → migrate → status → lint → typecheck → test → build → security:check）。
- （历史）`deploy-production.yml` 曾是事实上的发布链路（已删除）：**无 tag 触发、无 GitHub Release、无产物上传**；发布标识 = commit SHA（`KINGTURF_RELEASE_SHA` 注入，`/version` 端点回显并部署后校验）。
- 全部 package.json `version` 为 `0.0.0` 占位；人工决策 D2（2026-10-13）确认继续使用 commit SHA 作为唯一发布标识，不引入语义化版本替代链路，规则 §6.1 版本声明一致性在本项目标记为不适用。

## 3. 交互确认记录（仅 Tauri 填写）

**不适用。** §3.2 判定为「其他类型」，按 §3.4：

- 不询问 §3.3 的三个问题（是否生成 GitHub CI / 目标平台 / Release 发布方式）；
- **不生成**多平台打包与 Release 流水线；
- 基础门禁（lint / typecheck / test / build / format）按规则 §5 阶段 3 在现有链路上补强（git hooks、commitlint、覆盖率门禁等，详见 `docs/exec-plans/active/harness-migration.md`）。

> 记录：框架判定 = 其他类型，本项不适用多平台打包与 Release 流水线（2026-10-12）。

## 4. 落地说明

- 阶段 1 **未生成、未修改**任何 `.github/workflows/` 文件（规则 §5 阶段 1 禁止事项）。
- **阶段 3（2026-10-12）**：新门禁（`doc:lint`、`structure:check`、structure-gate 自测、scripts/analysis 的 eslint 覆盖）全部经根 `package.json` 的 `ci:local`/`test` 脚本接入——`ci.yml` 执行的正是 `pnpm ci:local`，因此**未改动任何 workflow 文件**即让 CI 自动获得新门禁。本地另有零依赖 git hooks（`.githooks/`，`prepare` 激活）。门禁全清单见 `docs/GATES.md`。
- **D5（2026-10-13）**：`structure:check` 已切换为无 `--report` 的拦截模式；文件 ≤800 行、函数 ≤200 行、嵌套 ≤5 层，当前真实树强制违规 0、白名单信息性豁免 31 条（7 个 G1 文件、24 个 G2 嵌套热点），白名单外新增 G1/G2 会使门禁退出码为 1。
- 部署链路文档（**仅 `workflow_dispatch` 指定 commit_sha → validate → verify → SSH → Docker → 探针；无 tag 触发、无 GitHub Release、无产物上传**）见 `docs/RELIABILITY.md`。

## 5. 变更历史

## 6. Fastify 接口限流（2026-12-24）

`apps/api/src/routes/fastify/registry.ts` 注册的 `@fastify/rate-limit` 使用跨逐请求 Fastify 实例共享的 `ContactRateLimitStore`。对已认证写请求（POST/PUT/PATCH/DELETE）在 `preHandler` 阶段执行，超额返回 429，业务 handler 和仓储不会运行。默认键由租户、员工、读写类别和固定业务操作组构成；路径参数不进入键，防止按对象 ID 绕过配额。一般 GET/HEAD/OPTIONS 不计入全局写额度；下表中列出的业务读取在 Fastify route `config.rateLimit` 上显式限流。下面的限制均按 **60 秒窗口**计算：

| 操作组 / 路由范围                                                    | 每租户、员工额度 | 说明                                         |
| -------------------------------------------------------------------- | ---------------: | -------------------------------------------- |
| 报价策略评估 `/quotes/policy-evaluation`、对账 `/reconciliation-*`   |               10 | 高成本计算分别独立计数                       |
| MRP 计算 `/mrp-runs`                                                 |               30 | 与 MRP 策略、需求及建议操作分桶              |
| 报价写入 `/quotes`、银行收款 `/bank-payments`、发运与仓库出入库      |               30 | 报价、收款、发运、仓库操作分别按业务组计数   |
| 其它 Fastify 写接口                                                  |              120 | 包括 CRM、采购、制造、质检、催收等固定操作组 |
| 客户报价打印读取 `/quotes/:revisionId/customer-print`                |              120 | 跨修订共用额度，与报价写入分别计数           |
| 客户列表、详情与 360 读取                                            |              120 | 显式路由额度；独立于客户写额度               |
| 质检、库存移动、发运及仓库来源与位置、发运列表及详情读取             |               60 | 显式路由额度；独立于对应写额度               |
| 客户联系人路由                                                       |              120 | 显式规则；列表、详情、创建共用同一 actor 桶  |
| 采购单短交关闭 `/purchase-orders/:orderId/lines/:lineId/short-close` |               30 | 显式 `groupId` 桶，与普通采购单写操作分开    |

商机、技术方案、报价、成本矩阵、CTR、销售政策、信用、线索、客户、客户活动、供应商、询价、采购单、收货、供应商报价和制造主数据的业务读取每组每分钟 120 次。列表与详情共用各组额度，线索池与线索列表共用，信用额度与信用决策共用，物料、BOM 和工艺路线共用制造主数据组。采购单建议来源选择器（`/purchase-orders/proposal-sources`）独立计数，每分钟 60 次，与采购单列表和详情的 120 次额度互不占用。客户报价打印保留独立额度。库存移动来源每分钟 60 次。以上为应用单进程额度，需结合实际业务流量复核。

限流键使用经认证的 `companyId` 和 `employeeId`，再加读写类别与受控操作组；门槛不信任请求体提供的租户或员工标识。联系人有意跨读写共享既有额度，采购短交通过独立 `groupId` 保持独立。`ContactRateLimitStore` 的计数 map 为进程共享、短窗口过期清理，适配每请求创建的 Fastify 路由组；多进程/多副本部署若要跨进程统一配额，需换集中式 store。验证记录：报价写入第 31 次为 429 且仓储调用数不再增加；受限来源 GET 第 61 次及仓库出库 POST 第 31 次在仓储前返回 429；不同读写操作/员工额度隔离；联系人列表与详情共用既有额度；采购短交额度仍独立。定向 Fastify 测试与实现证据登记在 `docs/evidence/all-modules-mvp-delivery-2026-12-02.md`。

2026-11-26，不可变恢复报告格式口径（TD-GATE-008）：原manual报告与C内report.json必须原字节全等，不能由格式化重写后仅重算批准摘要。独立修复4f934cd仅在.prettierignore排除 `release-materials/compatible-recovery/*/report.json`；真实非报告canonical夹具旧退出1、新退出0，另五类文件仍受检查，六项边界符合预期且原字节不变。完整format:check通过；内容、来源、时序、原件与摘要绑定继续经既有材料门。见[集成验收§9.2](evidence/ux-wave-integration-2026-11-26.md#92-不可变恢复报告的格式门禁冲突)。

2026-11-26，production 构建口径纠正（TD-GATE-007）：`ci:local` 父 shell 继续使用 `NODE_ENV=test`，仅 build 子命令显式设为 `NODE_ENV=production`，与实际发行镜像保持相同编译模式。独立同源控制实验确认原 test 构建注入 JSX 开发元数据，造成 18 个 hash 路径及 index/manifest 字节差异；production 全49发行文件已与实际镜像逐文件 SHA-256 匹配。旧 test 构建浏览器回执保留，最终集成完整 CI 与 production 字节浏览器验收另跑。详见[集成验收 §5](evidence/ux-wave-integration-2026-11-26.md#5-production-构建口径纠正td-gate-007)。

2026-11-26，发布步骤摘要修复（TD-GATE-006）：`release.yml` 与 `release-images.yml` 的「Emit immutable digests」步骤原以无引号 heredoc（`cat >> "$GITHUB_STEP_SUMMARY" <<EOF`）写 Markdown 摘要，反引号包住的镜像摘要被 bash 当作命令替换执行，摘要值为空且日志出现 `command not found`（job 退出码与 `GITHUB_OUTPUT` 不受影响）。两处改照 post 任务「Publish release summary」已有的 printf 写法，步骤名、id、`GITHUB_OUTPUT` 两行、env、needs、job 依赖不变；新增静态守卫 `tests/workflows/step-summary-heredoc.test.mjs` 接入 `test:release-guardrails`（`ci.yml` 未改）。本地 bash 探针验证修复后脚本三行摘要正确、stderr 干净，基线 `4a93003` 旧写法对照复现缺陷；后继正式release.yml run45871553369的build摘要与post摘要步骤均成功、原日志无command not found，实际双digest与正式OCI及部署回执一致；没有另抓步骤摘要视觉呈现。B/C1完整本地CI及本次正式verify均已通过；本条不将各独立批当时未跑的检查改成已跑。见[发布步骤摘要修复证据§7](evidence/gate-006-release-summary-2026-11-26.md#7-正式流水线后继验证)及[第十一次发布](evidence/ux-wave-release-2026-11-24.md#17-第十一次发布-120d6fc2026-11-27北京时间)。

2026-12-11，Docker Actions 同批升级为 Buildx v4.4.1、GHCR 登录 v4.8.0、镜像构建推送 v7.4.0。恢复和回滚工作流分别校验批准的登录 Action 钉点与其余工作流字节。此类升级合并前需在隔离环境验证 GHCR 推送与读取、镜像摘要、SBOM，以及从已发布镜像恢复和回滚。

2026-11-20，A-F3c 发布镜像扫描与 SBOM（审计 A3 P1-4）：`release-images.yml` 双镜像 build-push 追加 `sbom: true` + `provenance: mode=max`（顶部权限新增 id-token:write + attestations:write）；推送后、digest 输出前以 aquasecurity/trivy-action（v0.36.0 full SHA 钉扎）按 digest 扫 HIGH,CRITICAL（exit 1 断言），并生成 CycloneDX SBOM 与扫描表随 step summary 展示。发布语义不变：扫描失败不回滚已推送构建，但 run 结论置败，recover 通道（要求 release-images conclusion=success）无法消费未过检镜像。tag→digest 由 image index 解析，控制脚本 oci_image_transport.py 原生支持 index 摘要。

2026-12-11，CodeQL 的 `init` 与 `analyze` 同步固定到 v4.39.4 的同一完整提交 SHA。[Dependabot 配置](../.github/dependabot.yml)将 `github/codeql-action/*` 归入同一组，防止拆分升级造成扫描版本不一致。合并此类更新前，核对 CI 和两个 CodeQL 扫描均通过。

2026-11-20，A-F3b SAST 接线（审计 A3 P1-3）：新增 `.github/workflows/codeql.yml`——CodeQL（workflow 化 Default Setup：init→analyze 矩阵），覆盖 javascript-typescript 与 actions 双语言，pull_request + push(main) 触发，permissions 最小化为 contents:read + security-events:write。选 CodeQL 而非 semgrep 免费档的理由：本仓库为 public repo，CodeQL 对公开仓库免费可用；若仓库转私有且无 GHAS，SARIF 上传将失败，届时在此记录替代方案决策。github/codeql-action 钉 v4.39.3 full SHA（A-F3a 规则）。

2026-11-20，A-F3a 供应链加固（审计 A3/A4）：全部 7 个 workflow 的第三方 action（pnpm/action-setup v6.1.1、docker/setup-buildx-action v3.12.0、docker/login-action v3.7.0、docker/build-push-action v6.19.2、webfactory/ssh-agent v0.10.0）从 tag 改钉 full-length commit SHA；一方 `actions/*` 前缀按 GitHub 官方建议保留移动主版本 tag。静态断言 `tests/workflows/actions-sha-pinning.test.mjs` 接入 ci.yml quality job（先于 ci:local 执行），防止钉扎退化回 tag。

2026-10-16，2e护栏先行：ci:local在structure:check后新增service:check，test:release-guardrails新增Service边界真实CLI自测。无workflow改动，无业务迁移；范围与限制见[Service边界护栏](engineering/service-boundary-guard.md)。旧CI审计记录是历史快照，当前执行顺序以package.json为准（14步）。
2026-11-24，多会话隔离运行（主协调，TD-TEST-021）：本地 `pnpm ci:local` 可在独立 git worktree + 一次性 PostgreSQL 容器上并行运行。此前发布演练测试在无本机 psql 客户端时把 `docker exec` 的容器名写死为 compose 服务，`DATABASE_URL` 指向其他实例即跨实例混用（`FATAL 3D000`），并发运行的演练库也都落在同一主容器里。`14d8e74` 改为按 `DATABASE_URL` 端口解析容器：5432 端口（GitHub CI 的服务容器端口）行为不变，其他端口找不到容器时演练显式跳过。配方：`git worktree add <dir> <sha>` 后在其中 `pnpm install --frozen-lockfile`；`docker run -d --name <name> -e POSTGRES_DB=<含 test 段的库名> -e POSTGRES_USER=kingturf -e POSTGRES_PASSWORD=<口令> -p 127.0.0.1:<独占端口>:5432 postgres:17.7-alpine3.23`；`NODE_ENV=test DATABASE_URL=postgresql://…@localhost:<独占端口>/<库名> pnpm ci:local`。首次合跑 UX 波次的集成 回执：`14d8e74` EXIT=0 / 649s（15 步全过），见台账 TD-TEST-021 所在段。配方里的 `POSTGRES_USER=kingturf` 不能换成默认的 `postgres`：发布演练会进 `DATABASE_URL` 指向的容器、以 `kingturf` 角色执行，用默认超级用户起的容器会报 `role "kingturf" does not exist`（MFG-3B 与 PROC-3 两个会话先后踩中，TD-OPS-004）。workflow 零改动。
2026-11-24，本地真浏览器 e2e（主协调，TD-TEST-023 待入库）：浏览器经 Docker 中转访问宿主机上的预览与 API 时，首屏约 70 个新连接偶发 TCP 建连卡顿约 15 秒，`p1-demo.spec.ts` 随机失败 1–2 例（trace 分段计时：连接建立 14.7 秒，服务端 42 毫秒即答）。浏览器、预览代理、API 三个进程放进同一个 Playwright 容器、只有数据库连接穿过 Docker 后，仓库原配置三轮 11 / 11。workflow 零改动。见[UX 波次真浏览器验收](evidence/ux-real-browser-verification-2026-11-24.md)。

2026-11-24，推送 CI 超时预算（主协调，TD-GATE-004）：`ci.yml` 的 quality 任务上限原为 15 分钟，而测试套件增长后在 GitHub runner 上 API 套件约 609 秒、全链约 16–17 分钟；上一次绿色运行 14 分 44 秒已贴线。发布 `d1dc0f3` 时，推送触发的 CI（run 45306133010）在 API 178 个文件与 Web 48 个文件全部通过后约 40 秒被超时终止，没有任何测试失败；同一提交在发布流水线的 verify 任务（上限 45 分钟）里跑同一条 `pnpm ci:local` 并通过，随后完成真实启动冒烟与部署。上限提到 30 分钟。见 [UX 波次发布记录](evidence/ux-wave-release-2026-11-24.md)。

2026-12-03，MVP 扩展后的合并树运行在约 24 分钟完成 API 套件（246 个文件），随后通过 Web 套件（79 个文件），但 `quality` 仍因 30 分钟上限中止。上限设为 45 分钟，为剩余包的检查、生产构建和审计留下时间。发布 verify 另含候选镜像演练，上限为 60 分钟。质量命令与合并汇总的失败条件继续使用原契约。[GitHub CI](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/46997184338)

| 日期       | 变更                                                                                                        | 原因                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 2026-11-26 | 发布摘要步骤无引号 heredoc 改 printf（TD-GATE-006）                                                         | 反引号在无引号 heredoc 内被 bash 当作命令替换执行，摘要值为空                                         |
| 2026-11-24 | ci.yml quality 任务超时 15 → 30 分钟（TD-GATE-004）                                                         | 套件耗时超过上限：推送 CI 在全部 API 与 Web 测试通过后被超时终止，main 最新提交的检查显示为 cancelled |
| 2026-11-24 | 本地 ci:local 支持独立 worktree + 一次性 PG 容器并行运行；发布演练按 DATABASE_URL 端口解析容器（`14d8e74`） | 并发 CI 的演练库互相删除、`DATABASE_URL` 与演练容器跨实例混用（TD-TEST-021）                          |
| 2026-11-20 | A-F3c：release-images 加 trivy HIGH+ 拦截、SBOM/provenance=max                                              | 审计 A3 P1-4：发布镜像无 CVE 扫描/SBOM/provenance attestation                                         |
| 2026-11-20 | A-F3b：新增 codeql.yml SAST（TS+actions 双语言矩阵）                                                        | 审计 A3 P1-3：无 SAST；public repo CodeQL 免费可用                                                    |
| 2026-11-20 | A-F3a：第三方 workflow action 全量钉 commit SHA + ci.yml 静态断言                                           | 审计 A3/A4 供应链风险：移动 tag 可被上游重指，SHA 钉扎不可变                                          |
| 2026-11-19 | 前端引入组件层框架（§1「运行时依赖仅 pg」自 U1 起为历史时点）                                               | [ADR-0014](adr/0014-frontend-component-layer-and-framework.md)：pg+preact+@preact/signals             |
| 2026-10-12 | 建档：落盘框架判定（其他类型/非 Tauri）与现有 CI 审计结论                                                   | Harness 改造阶段 1 产出物（规则 §5 阶段 1 / §3.4）                                                    |
| 2026-10-12 | 修正 §4 表述：「tag/dispatch」改为「仅 workflow_dispatch 指定 SHA」                                         | 人工审核 P2：实际 workflow 无 tag 触发，原表述会误导后续会话补出不存在的 tag 发布链路                 |
| 2026-10-12 | 阶段 3 门禁经 ci:local 脚本链接入（workflow 零改动）                                                        | 规则 §5 阶段 3；门禁清单见 docs/GATES.md                                                              |
