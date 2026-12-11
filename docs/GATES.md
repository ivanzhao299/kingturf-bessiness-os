# GATES.md（门禁清单）

终验B新增G5（2026-10-20）：[完整函数设计](tasks/harness-final-g5-design-2026-10-20.md)/[真实验证](evidence/harness-final-g5-evidence-2026-10-20.md)。structure:check新增全生产src完整函数AST≤200，含嵌套/回调；四存量精确限期表独立于原29/G3，SG2026-11-18零时到期，失配/增长/新超限/坏表/到期/陈旧表均硬失败，--report也不放宽。修复须拆职责或独立授权，禁止目录放行/自动续期。原下方“函数200未新增强制”等是历史；本轮定向48过、真实201/过期/缺表红→还原绿，实际提交HEAD全CI另补。

> 阶段 3 产出（规则 §5）。每项：触发时机 / 失败含义 / 修复指引。**任何新提交都必须通过全部 CI 链门禁**（A-F1 起 ci:local 为 15 步：audit:scan 已插入 build 与 security:check 之间）；本地提交另过两个 git hook。
> 选型说明：git hooks 采用零依赖方案（`.githooks/` + `core.hooksPath`，等效 commitlint + lint-staged），与仓库零依赖哲学一致（core-beliefs「偏好可内化技术」）。

## 全系统 MVP 重构的门禁演进（设计）

实施时按契约区分持续必过项、兼容窗口、业务期望替换及旧入口退役。M0 建清单，M1–M3 随功能启用新必跑项，M4 对精确候选作双视口跨岗及迁移恢复验收。旧版 parity、界面快照和覆盖率分别提供不同证据。每个代表用例的处理方式及切换条件见[重构时如何接管旧测试](tasks/all-modules-mvp-implementation-2026-12-02.md#重构时如何接管旧测试)。

## CI 链（`pnpm ci:local`，GitHub Actions `ci.yml` 执行同一命令）

2026-11-26（TD-GATE-008）：规定路径 `release-materials/compatible-recovery/*/report.json` 保存实际manual原报告的不可变字节，已通过既有.prettierignore精确排除格式改写。批准、descriptor与transport-source等其余JSON继续格式检查；原报告内容、来源、时序与摘要仍由严格材料门和automatic原件绑定核验。先登记／独立fix及六项真实formatter边界见[集成验收§9.2](evidence/ux-wave-integration-2026-11-26.md#92-不可变恢复报告的格式门禁冲突)。

2026-11-26（TD-GATE-007）：测试、数据库 guard 与迁移继续在 `NODE_ENV=test` 下运行；build 子命令显式 `NODE_ENV=production`，与发行镜像编译模式一致。浏览器验收须使用该 production 构建并与实际镜像逐文件原字节对账，不能沿用旧 test 构建结果。因果实验与旧回执边界见[集成验收 §5](evidence/ux-wave-integration-2026-11-26.md#5-production-构建口径纠正td-gate-007)。

当前覆盖率由 Vitest 与 `@vitest/coverage-v8` 统一固定在 5.1.2，仍按七个工作区包的完整生产源码清单统计。纯重新导出模块没有覆盖计数时，保留声明行并按未覆盖计。整体 75%、领域 90%、API 仓储 70% 和已固定的历史基线继续生效。

阶段5覆盖率接线：原test步骤改为 `test:coverage`（原工具单测＋coverage工具单测＋六包原Vitest串行v8），末尾按整体75/domain90/API仓储70及真实B不下降同时检查；`coverage:measure`仅首测，不是验收绕过。缺报告/旧run/未import漏源/源范围变化均失败，修复指引禁止缩分母。B已真实冻结；278f22a真实check六包测试全绿、计数同B，但三目标未达明确exit1/108680ms。豁免双写scanner已接原DB guard前：真TS注释/台账status与精确path:line/理由日期匹配，Singapore次日到期，15工具项实际过/全仓active0；不缩分母，approval引用不冒充人类真伪自动核证。最终达标/完整CI仍待，不把接线写成验收通过。细节见[首测协议](evidence/harness-stage5-coverage-protocol-2026-10-17.md)。下表旧步骤编号/名称保历史。

| #   | 检查名                                                                                              | 触发时机                                                    | 失败含义                                                                                                                                                                                                                                                                                                                                                            | 修复指引                                                                           |
| --- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1   | `format:check`（prettier）                                                                          | ci:local 第 2 步；pre-commit（仅暂存文件）                  | 格式不一致                                                                                                                                                                                                                                                                                                                                                          | `npx prettier --write <文件>` 后重新 add                                           |
| 2   | `doc:lint`（[doc-lint.mjs](../scripts/analysis/doc-lint.mjs)）                                      | ci:local 第 3 步                                            | AGENTS 行数/必填节违规；docs 文件未被 index 收录；索引/AGENTS/ARCHITECTURE 死链；**台账主表结构损伤**（只含「                                                                                                                                                                                                                                                       | 」的孤行、未以「                                                                   | 」结尾的行、主表断开或列数不一致、ID 重复、状态为「未修；已上生产」） | 按报错补 index 行或修路径；新增 docs 文件必须同步登记 index。台账结构损伤：把孤立的「 | 」接回上一行末尾，状态单元格内不要写换行（登记脚本须把整格作为一行写入并在写后校验） |
| 3   | `structure:check`（[structure-gate.mjs](../scripts/analysis/structure-gate.mjs)，拦截模式）         | ci:local 第 4 步                                            | **G1 文件 >800 行 / G2 嵌套 >5 层（D5 已启用拦截，存量白名单信息性放行）**；**G3 SQL 模板插值白名单外一律失败**（白名单=**形状 × 可信根双重约束**：片段根∈登记集合、join 根∈{clauses,where}、索引=精确对、调用式钉死 scope(context,…)、String() 参数 token 受限、双字面量三元禁反引号；存量值插值 6 处显式豁免至批次 1）/ G4 逐 defineRoute 缺 validate（**强制**） | 见报错内嵌修复指令；新增复杂度白名单须在脚本内显式登记（原因+到期批次）并记台账    |
| 4   | `verify:frontend-capabilities`                                                                      | ci:local 第 5 步                                            | 前端能力清单与实现脱节                                                                                                                                                                                                                                                                                                                                              | 按 scripts/verify_frontend_capability_manifest.mjs 输出补齐                        |
| 5   | `ci:database:guard`                                                                                 | ci:local 第 6 步                                            | 测试库目标不合规（非回环/名称不含 test）                                                                                                                                                                                                                                                                                                                            | 检查 `DATABASE_URL` 指向一次性测试库                                               |
| 6   | `db:migrate` + `db:status`                                                                          | ci:local 第 7-8 步                                          | 迁移失败或状态 drifted                                                                                                                                                                                                                                                                                                                                              | 迁移是 append-only + sha256 校验：勿改已应用文件，新增迁移修正                     |
| 7   | `lint`（eslint strictTypeChecked）                                                                  | ci:local 第 9 步；pre-commit（暂存 TS/MJS）                 | 类型/风格违规（比常规 strict 更严）                                                                                                                                                                                                                                                                                                                                 | 按规则名逐条修；scripts/analysis/\*.mjs 为 disableTypeChecked 范围                 |
| 8   | `typecheck`（tsc --noEmit）                                                                         | ci:local 第 10 步                                           | 类型错误                                                                                                                                                                                                                                                                                                                                                            | 按 tsc 输出修；勿用 any 绕过（TD-ARCH-001 教训）                                   |
| 9   | `test`（先 `test:release-guardrails` 自测，后各包 vitest）                                          | ci:local 第 11 步                                           | 发布护栏自测失败 / 单测或集成测试失败                                                                                                                                                                                                                                                                                                                               | guardrails 自测防"门禁本身失效"；API 集成测试串行（vitest.config.ts maxWorkers=1） |
| 10  | `build`（tsc + vite；JS≤12KB／CSS≤27KB gzip；CSS=HTML∪manifest 静态可达归一化去重并集）             | ci:local 第 12 步                                           | 编译失败或登录入口超预算                                                                                                                                                                                                                                                                                                                                            | 按编译错误修；预算超标需拆分/懒加载，不得调高阈值                                  |
| 11  | `audit:scan`（[audit-scan.mjs](../scripts/analysis/audit-scan.mjs) S1 密钥字面量/S2 git 跟踪 .env） | ci:local 第 14 步（build 后、security:check 前；A-F1 接入） | S1 命中真实密钥或 S2 发现被跟踪 .env（.env.example 模板例外）                                                                                                                                                                                                                                                                                                       | 按命中行整改代码或解除跟踪后重跑                                                   |
| 11  | `security:check`（pnpm audit --prod --audit-level high）                                            | ci:local 第 13 步                                           | 生产依赖存在 high+ 已知漏洞                                                                                                                                                                                                                                                                                                                                         | 升级依赖并跑全量测试                                                               |

## 本地 git hooks（`.githooks/`，`pnpm install` 时经 `prepare` 自动激活）

3c⑨完成检查点：源码8a3b00c稳定干净实际HEAD全CI0/177320.318ms；[列表工具证据](evidence/frontend-3c9-register-tools-2026-10-16.md)。10runtime/1type≤144/完整函数138/AST5/root3880；8实际逆展开含七state与3JSON桥/profile/剩余入口顺序/70公开457链/十目标红绿齐。旧新扩展33与纯JS26绿，原夹具正常29也绿；首新探头假设失败/type与lint失败保留，完成docs实际HEAD另全CI，31旧豁免不撤。

3c⑧完成检查点：源码541376f稳定干净实际HEAD全CI0/183823.324ms；[基础共享证据](evidence/frontend-3c8-shared-foundations-2026-10-16.md)。六runtime≤289/完整函数103/AST5，43完整声明及剩余入口AST/顺序全等、70公开457链冻结；六真实目标红绿/旧新29/预算11367-1898齐。完成docs实际HEAD另全CI，原31豁免不撤，不据迁出结清日期/巨石债务。

3c⑦完成检查点：[共享装配证据](evidence/frontend-3c7-commercial-assembly-2026-10-16.md)。源码944a175稳定干净实际HEAD全CI0/185605.700ms；9新TS≤300/完整函数148/AST5/root5203/商业函数160，10逆展开/21导入边/70公开457链/八目标红绿/旧新29与纯JS24齐。TD-TEST-007仅登记40项，原31豁免/预算/114冻结，共享残留未结清，完成docs实际HEAD另全CI。

3c⑥完成检查点：[制造采购质量证据](evidence/frontend-3c6-operations-2026-10-16.md)。源码3f77a81/独立工具830d1fb各实际干净HEAD完整CI0；28新TS≤221/完整函数143/AST5、36逆展开/70公开457链/27目标红绿/旧新11/两次正常28及纯JS23齐。TD006先复开后独立旧红新绿工具修复，旧失败保留；只读卡不充作写矩阵/Playwright，原31豁免/预算/driver10/web114冻结，完成docs另全CI后续共享残留。

3c⑤完成检查点：[资金风险证据](evidence/frontend-3c5-finance-risk-2026-10-16.md)。源码00766d6稳定干净实际HEAD完整CI0/175184.510ms；9新TS≤232/完整函数116/AST5、15helper逆展开/70公开457链、八实际runtime目标红→各还原114绿齐。旧新④⑤组合16与全部组合24/网络三零/自有清理全真，纯JS19另计；原114初绿不冒称新源负向覆盖，未真实写矩阵或Playwright，完成docs实际HEAD另全CI。

3c④完成检查点：[订单履约证据](evidence/frontend-3c4-fulfillment-2026-10-16.md)。源码6ade731稳定干净实际HEAD完整CI0/182166.585ms；11runtime+1type≤231/完整函数165/AST5、21helper＋原type/predicate逆展开/70绑定457链、11目标红绿和权限缺一红绿齐。旧新展开11及组合19/14不同route、纯JS18独立计数；首红与旧dist补展开史保持，不称全部21视图/真实授权矩阵或Playwright，完成docs实际HEAD另CI。

3c③完成检查点：[信用合同证据](evidence/frontend-3c3-agreements-2026-10-16.md)。源码e401d27稳定干净实际HEAD完整CI0/182693.526ms；四新TS≤196/完整函数147/AST5，7处逆展开/70绑定/457完整断言、三个目标真红→还原114绿、旧新9及组合15只读CDP齐。新增未冻结文档探头失败与收回均留证，TD-WEB-004仅登记不修、现39项；文档行/OCR/上传与Playwright不计覆盖，完成状态docs实际HEAD另CI。

3c②完成检查点：[成本政策报价证据](evidence/frontend-3c2-pricing-2026-10-16.md)。源码9429a31全CI0/177525.943ms，独立driver3f3aae7全CI0/184806.065ms，均稳定干净实际HEAD；12新TS≤610/完整函数135/AST5，70绑定457断言/114及11目标红绿、真实完整逆展开齐。CDP纯JS16和两次无trace合并13（8不同路由）另计，旧两失败/诊断绿/有限竞态保留；TD-TEST-006工具边界已修复、台账现38原37历史不改。当前仅完成docs归并，文档HEAD另全CI，不混作Playwright/21域全矩阵。

3c②现时后补：9429a31干净HEAD全CI0/177525.943ms；TD-TEST-006工具候选旧红→新driver10/纯JS总16绿、真实无trace合并13绿且网络/资源清理全真。原3秒/断言/onlyRoute/网络硬闸不放宽；工具HEAD全CI仍须真实核验，不由新绿反推旧失败根因全证，见3c②证据。

3c②候选：[成本政策报价证据](evidence/frontend-3c2-pricing-2026-10-16.md)。12模块≤610/完整函数135/AST5，原114/457/70、37处实际逆展开、11目标逐次红绿及0硬31豁免/39-19/预算11368-1898局部已绿；旧pricing10、诊断组合13和无诊断组合两次失败分开计数，driver稳定取点单责待闭环。提交后实际HEAD全CI另跑，不沿用85affd3 CI或诊断绿作无诊断覆盖。

3a唯一现时总表：[公共层检查点](evidence/frontend-3a-checkpoint-2026-10-16.md)。七个新TS模块全部实测≤800/AST≤4、62个有body函数最长175；原31不撤。各下段快照及各小步证据中的“待CI/尚未实施”为历史时点，以该总表及后补实测为准，不把局部114/CDP当稳定HEAD完整CI。

3c①源码检查点：[线索方案完成证据](evidence/frontend-3c1-sales-2026-10-16.md)。a34df41稳定干净实际HEAD全CI0/167522.718ms，原114/API17099等PG链/读源22/CDP纯JS5/39-19/0硬31软/预算全通过；三视图最大480/完整函数151/AST5，70绑定457原断言及实际新源变异齐。CDP旧新10/七不同路由另计，首新路由超时与原样复跑绿保留、原因未定；当前完成docs检查点HEAD另完整CI，不混作Playwright全套。

3b源码检查点：[CRM域完成证据](evidence/frontend-3b-crm-2026-10-16.md)。487d698稳定干净实际HEAD全CI0/177297.989ms，包含22读源自测/39-19、原114/全部PG链、0硬31软/预算；70绑定457完整断言链、四目标真实红绿和CDP7分开计数。授权47a8ee5/门禁36b1153独立，门禁当时局部绿未倒称独立HEAD全CI；最终文档5a5c586随后全CI0/169744.518ms，非沿用源码CI。

3a早期后补快照（历史）：form86e7026完整CI真实0/182105.292ms；locale两表/函数完整提取、web114/预算11369-1898/七场景CDP通过，独立HEAD完整CI随后。此前form“验证中”为原时点，后续以[locale证据](evidence/frontend-3a-locale-2026-10-16.md)与[form证据](evidence/frontend-3a-form-2026-10-16.md)为准；HTTP/navigation未迁移，不等于整批收尾。

批次3 C3当时更新快照（历史）：新增web四目录`apps/web/src/{shared,crm,commercial,governance}/`的G2复用原routes AST≤5，G1原全扫≤800；walk仅允许四prefix内部routes递归，不扩其他旧路径。原31/G3/G4/其他G2规则保持，函数200仍独立量完整函数。175be7d完整CI真实exit0，38自测/29 CLI及计时来源见[新web护栏](evidence/frontend-c3-guard-2026-10-16.md)。首[form小步](evidence/frontend-3a-form-2026-10-16.md)已提取并完成旧新正文/切片及变异证明，新源码完整门禁随后记录，不等于3a整批已完成。

CDP harness后补快照（历史）：`fixtures.test.mjs`及`network-policy.test.mjs`纯JS自测已接入根test:release-guardrails（当前4 tests，独立于Vitest）；真实Chrome六场景及定向负向仍手动串行，Windows ownership.NET/lifecycle不接默认跨平台CI。静态资源白名单/精确stub、目标view可见与真实DOM负向、成本q/ACK窗口等见[CDP基线](evidence/frontend-cdp-harness-2026-10-16.md)。该六场景段及下段“harness尚未实施”保留各原时点快照；现时C3已完整CI0、3a首form提取验证中，新增七场景/四路由范围见form证据，原31/G3/G4/D5不变。

Windows CDP临时验证通道（ad0435e裁定）：根`pnpm lint`显式扫描`scripts/e2e-cdp/*.mjs`，沿用现有脚本JS lint规则，零新依赖/不改workflow；浏览器预检和生命周期负向为手动串行独立计数，不并入Vitest114或Playwright。真实通道、精确owned profile清理、异常/信号实测和阶段5补跑边界见[CDP预检证据](evidence/windows-chrome-cdp-preflight-2026-10-16.md)。五类harness尚未实施，不以启动成功冒称覆盖；既有31豁免/G3/G4/D5不变。

2e新增独立门禁（2026-10-16）：`service:check`在structure:check后执行，因此当前ci:local共14步；上表第5步及以后顺延1步。AST/类型规则S1–S4及精确能力边界见[Service边界护栏](engineering/service-boundary-guard.md)。`node --test scripts/analysis/service-boundary-gate.test.mjs`经test:release-guardrails随pnpm test执行真实CLI注入/合法对照。此项不修TD-GATE-003，不更改G1/G2/G3/G4或D5/既有豁免。

| 检查名       | 触发时机     | 失败含义                                                         | 修复指引                                                                       |
| ------------ | ------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `pre-commit` | `git commit` | 暂存的 ts/mjs/css/md/json 未过 prettier；暂存 TS/MJS 未过 eslint | 按报错修后重新 add；紧急跳过：`git commit --no-verify`（必须在后续提交补修复） |
| `commit-msg` | `git commit` | 提交信息非 Conventional Commits                                  | 格式 `<类型>(<范围>)?: <说明>`；类型见 hook 内清单；Merge/Revert 自动放行      |

## 豁免机制（规则 §5 阶段 3 子任务 11）

下表为旧记录快照，保留原7＋24/31口径，不当作本轮现时输出；当前为32＝旧31（实测9G1＋22G2）＋1精确限期AST例外，逐条基线及处置见文末本轮更新。

| 豁免                  | 位置                                                                                   | 要求                               | 到期                                                                   |
| --------------------- | -------------------------------------------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------- |
| 复杂度白名单（G1/G2） | structure-gate.mjs 的 `SIZE_WHITELIST`/`NESTING_EXTRA`                                 | 显式原因 + 到期批次 + 台账 TD 关联 | 对应批次完成时移除（当前实测 31 条：7 个 G1 文件 + 24 个 G2 嵌套热点） |
| 覆盖率豁免            | 台账状态「已豁免」+ 代码 `// coverage-exempt(reason, until-YYYY-MM-DD)`（阶段 5 启用） | 双写一致，结构测试校验             | 到期日次日自动恢复拦截；续期须人工确认                                 |
| hook 跳过             | `--no-verify`                                                                          | 仅限紧急；后续提交必须补修复       | —                                                                      |

## D5（复杂度阈值：文件 ≤800 行 / 函数 ≤200 行 / 嵌套 ≤5 层）

以下为启用时点历史记录；本轮现时0硬/32软及函数200能力边界见后补，不把旧31作为当前总量。

D5 已于 2026-10-13 启用：结构门禁默认拦截 G1/G2，白名单内 31 条仅输出信息、不计失败；白名单外新增 G1/G2 退出码为 1。当前真实树为强制违规 0、白名单豁免 31 条，存量热点按到期批次逐步移除。

## 已知扫描范围限制（2026-10-16）

当前 `structure-gate.mjs` 的 `walk:55–63` 跳过 `routes`，而 `runChecks:235–244` 的 G1/G2/G3 共用该 sourceFiles；245–250 只对 routes 另跑 G4。因此 routes 目前**不受 G1 文件、G2 缩进及 G3 SQL 插值的机械扫描**，仅 G4 逐定义校验生效。上文门禁规则与历史启用记录不能当作 routes 已覆盖的证据；D5 对已扫描路径继续拦截，不改为 report，也不新增白名单。

已独立登记 [TD-GATE-003](exec-plans/tech-debt-tracker.md)：P1工程门禁覆盖缺口、未修复／待核实；静态遗漏已证，真实 routes 三类违规注入逃逸用例及存量全量影响未执行。2d 的独立文件/完整函数/明确控制流计量不能替代上述机械扫描或宣称现G2缩进规则已通过。本轮只披露及登记，不修脚本、不加豁免/扩G3可信根；后续独立门禁任务决策、阶段5接入前复核，并保留G4逐定义。

## 本地真浏览器 e2e（不在 CI 链内；涉及前端的批次在发布前执行）

`pnpm ci:local` 的前端单测跑在自研 mini-DOM 上，不算样式、不做真实布局，所以以下几类缺陷它看不到：元素被裁切、文字被压成一字一行、按钮呈浏览器默认外观、页面横向溢出、点击落到相邻条目、抽屉焦点行为。2026-11-24 的全站真浏览器验收一次就找出十多处，其中包括线上存在的采购订单详情 500 与侧栏条目不可达（[证据](evidence/ux-real-browser-verification-2026-11-24.md)）。

```sh
E2E_LOCAL_ADMIN_DATABASE_URL='postgresql://用户:口令@127.0.0.1:5432/任意库' \
  node scripts/e2e-local/e2e-local.mjs run
```

自建一次性专用库、自举合成全权限账号、在 Docker 官方 Playwright 镜像里起「浏览器 + 预览 + API」同容器栈，跑 `tests/e2e/p1-demo.spec.ts` 后自清；不需要项目所有者口令。全站走查用 `up` → `walk --viewport desktop` 与 `walk --viewport mobile` → `down`。用法、护栏与已知限制见[本地真浏览器 e2e 配方](engineering/local-e2e-browser-harness.md)。

| 什么时候跑                                        | 通过标准                                                                            |
| ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 任何改到 `apps/web`、`packages/ui` 的提交，推送前 | `run` 退出码 0（11 / 11）；两个视口的 `walk` 无控制台报错、无 ≥400 响应、无布局问题 |
| 新增页面、新增路由或导航改动                      | 另加：每个新增路由在两个视口下截图人工过目；路由可达且侧栏条目可见可点              |

它只覆盖读路径、一个全权限账号和 Chromium，不能替代人工验收；写流程的浏览器级冒烟见 TD-TEST-024。

## 变更历史

2026-11-24：新增「本地真浏览器 e2e」一节。工具由 UX-VERIFY 会话入库（`scripts/e2e-local/`，TD-TEST-023），主协调逐行复核后合并；同日 `ci.yml` quality 任务超时 15 → 30 分钟（TD-GATE-004：套件在 GitHub runner 上约 16–17 分钟，`d1dc0f3` 的推送 CI 在全部 API 与 Web 测试通过后被超时终止）。

**E1先行现时更新（2026-10-16）**：源码d9f43f6去掉相同role分支、AST6→5；门禁3231964删除精确path/hash/date例外，不延期，36自测及完整CI真实0/173.927秒。当前0硬/31软＝原9G1＋22G2逐条保持，任意API routes合法深度6/7仍强制失败；以下32/E1限期描述均是原验收时点历史，不再作为当前数量。web尚未实施最小AST模块范围，仍是旧格式算法/既有bootstrap白名单，不因API E1完成就声称新web已覆盖。前端Chrome与源码读取前置问题见[停报证据](evidence/frontend-batch3-preflight-blockers-2026-10-16.md)。G3/G4/D5阈值不变，函数200未新增强制。

**本轮最终现状（2026-10-16，待人工验收）**：B工程bd48b5a稳定干净HEAD完整CI实际退出0/171.698秒，36结构自测及协调独立8个AST/expiry样本通过，缺口覆盖已修复；0硬/32信息豁免，旧31逐条不变、仅新增E1。日期自动失效/提前批次2验收人工前置的区别如上，不暗示自动识别阶段。870个有body函数节点中唯一>200为foundationRoutes:89–610，含首尾522行，本轮不修该业务体量，不新增函数200规则；不是全体复杂度债已清。最后证据HEAD另跑完整CI后与A一并交人工验收，3/4/5不启动。

### TD-GATE-003修复候选现状（2026-10-16）

新增例外的日期到期由脚本自动强制；若批次2先进入最终验收，须在验收流程先移除或另行显式人工裁决此项，脚本不从计划文字推断人工验收状态。后者是人工验收阻断条件，不冒称代码已自动感知批次完成。

上节是发现时点原文，保留不回写。本次授权c75dd7b下，API routes已纳入G1文件及G3原SQL扫描，G4仍逐定义一次；routes的G2升级为AST词法函数/控制流深度，其他路径仍旧格式缩进算法。定义/原116逐文件maxIndent和AST预扫见[routes基线](evidence/routes-structure-baseline-2026-10-16.md)，顶层函数与回调每层+1不reset，分支/循环/三元按定义计数，try各词法同级分支取最大；对象/类型/格式/逻辑短路不新增层但不重置已有深度。800/5阈值不变，函数200未新增机械强制，不扩G3白名单或可信根，2e service护栏/D5无--report保持。

真实36自测含routes G1/G2/G3/G4进程拒绝及合法深格式放行、日期/hash/depth边界。全仓原31豁免逐条不变，现时实测原9G1＋22G2；新增1个authorization.ts当前全文SHA＋depth6的精确存量例外，2026-10-23 Asia/Singapore零时硬失效、与批次2最终验收前取先，原因/后续独立处置见台账TD-GATE-003-E1；变化/更深不放行，合计32而不是31。尚待本线稳定HEAD全CI/独立复核及人工验收，不以局部自测冒称全体复杂度债已清。

| 日期       | 变更                                         | 原因                                     |
| ---------- | -------------------------------------------- | ---------------------------------------- |
| 2026-10-12 | 建档：11 项 CI 链 + 2 个本地 hook + 豁免机制 | 阶段 3 产出（规则 §5 阶段 3 产出物要求） |

Batch4补充：service:check新增S5严格验证ADR-0012的惰性投影执行单元形状；S3继续检查原Promise与同步投影及共享/委托工作的仓储并集，阈值不变。详见[Service边界护栏](engineering/service-boundary-guard.md)及[ADR-0012](adr/0012_lazy_route_attempts.md)。
