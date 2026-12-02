# 全系统独立审查与隔离验收记录

日期 2026-12-01，源代码为远端 main 的 `b23435eafe0197329a0c44d439aac8925828531b`。第一至四节是首轮实际运行结果，第五节另记第二轮上下游专项，配套[完整版提案](../tasks/all-modules-mvp-review-2026-12-01.md)。从已发布的 `69d8115` 到本基线，Git 差异只含文档与发布回执。走查使用已有 production 构建，47 个应用文件逐个 SHA-256 与上一轮已验收清单一致，构建目录额外含 Vite 内部 manifest。浏览器、API、PostgreSQL 均在本地隔离环境，账号和业务数据为合成数据。

## 一、独立审查组

主线程重新派发给以下 8 个既有子代理，共用同一项目工作目录；主协调独立核对矛盾项、执行测试和写入报告。标识与本线程的子代理活动对应。各代理进行了只读源码/文档审查。

| 子代理               | 范围                            | 可回查的成果与纠偏                                                                                                |
| -------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `/root/review_a0`    | 应收、收款、佣金、风险、驾驶舱  | 驾驶舱与来源授权需交集，区分“今日余额”与历史截止。复审 F01–05 要求限定税务口径及隐藏字段检索断言。                |
| `/root/review_a1`    | 官网线索、CRM、经营入口         | 经营固定卡在真正入口挂载；联系人详情传空范围，当前 Web 另用客户 360。                                             |
| `/root/review_a2`    | 售前、报价、信用、合同与订单    | 追踪报价与订单精度、跨页交接、写后 DOM 和合同版本；旧测试在交接前已失效。                                         |
| `/root/review_b`     | 制造、MRP、成本，跨历史台账去重 | 成本测试印证驳回和分项金额问题，BOM 冻结已有正式裁定，MRP 快照已暂缓。                                            |
| `/root/review_c`     | 采购、库存、质量与物流          | 区分移动并发（0071已修）与履约过账（仍有缺口）；核实发运和投诉默认岗位缺少选择来源。                              |
| `/root/review_d`     | 治理、外壳、会话与键盘导航      | 治理告警旧组件未接入实际路径，移出缺陷；确认导航、退出和待办行操作问题。                                          |
| `/root/coverage`     | 业务文档、模板与全模块覆盖      | 第九条文档被隐藏；采购模板在概览及文档库仍可访问；开发基座计入 48 条。                                            |
| `/root/release_path` | 架构、CI、部署、恢复与可观测性  | 区分真实历史恢复与自动化模拟；查出旧迁移入口固定 74。复审 F06–12 要求补成本证据并区分练习环境和真实业务启用门槛。 |

## 二、本轮实跑

| 环境及入口                                       | 实际结果                                                                                                                             | 证据边界                                                                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| PG17，API 6 个集成文件                           | 39/39。shipment 8、dashboard 6、production 10、payment-read 3、CRM 10、QTC 2。                                                       | production 的 TD-COST-001/002 期望 23514/23505，绿色重现的是合法样例被拒的现状。                                  |
| PG17，API 2 个额外文件                           | inventory-concurrency 17、procurement 15，共 32/32。8 文件总计 71/71。                                                               | 覆盖库存锁与采购交易；发货业务何时产生扣库是另一条合同。                                                          |
| Web 文档行为                                     | contextual-documents-behavior 10/10。                                                                                                | 当前断言特意检查第 9 条不可见。                                                                                   |
| Chromium P1，真实 API/PG                         | p1-demo 11/11。                                                                                                                      | 多条验证预置单据的读取，实际写入范围以下行计。                                                                    |
| Chromium 桌面真实写流程                          | 6/6，必须步骤 32/32。线索 5、客户 3、采购收货 9、制造主数据 7、信用 4、报价 4。24 项历史检查本轮均未复现。                           | 本工具固定 1440×900，只测成功/拒绝分支中实际执行的步骤。手机本轮走查范围见下节。                                  |
| 成本转报价原产品测试，Chromium＋合成接口 fixture | 1 例失败，超时 30 秒，停在 cost-matrix-product-quality.spec.ts:473 等待“查看模型”。                                                  | 后面的生成决策、传递 ID、预选断言均未执行。更新用例必须从现行 UI 起步；当前发现的交接问题另有静态代码证据。       |
| 两视口直接检查工作台                             | 均出现静态预测和应收 0、“当前无阻塞”及服务端指标；本样本真实指标应收亦为 0。可访问树中“退出登录”按钮均为 0，壳代码亦无正常退出入口。 | 桌面点击“搜索客户、订单或业务编号”转到 customers，焦点标签 BUTTON。手机同一搜索文字不可见。此探针未评估读屏体验。 |

复核入口： [真库制造成本](../../apps/api/test/production-postgres.integration.test.ts) · [库存真并发](../../apps/api/test/inventory-concurrency-postgres.integration.test.ts) · [桌面写冒烟](../../scripts/e2e-local/write-smoke.mjs) · [P1 用例](../../tests/e2e/p1-demo.spec.ts) · [失败用例](../../tests/e2e/cost-matrix-product-quality.spec.ts#L473) · [本地浏览器配方](../engineering/local-e2e-browser-harness.md)。

## 三、导航逐页对账

主协调将两份 walk 报告的 navRoutes 和实际访问集合与 AppRoute 联合类型比较，三者各 48 条、集合相等。下表按界面导航顺序列出。桌面 1440×900、手机 390×844 各 48 达到、48 通过、跳过 0；两档各实开 23 个抽屉、操作 3 个状态筛选。探针检查抽屉焦点进入/循环/关闭/归还、脚本错误、请求失败与页面横向溢出。计数 0 表示该页未触发对应探针。全权限账号的可达性与有限探针无法代替默认单岗位写链和真人任务验收。[路由目录](../../apps/web/src/shared/navigation.ts) · [走查实现](../../scripts/e2e-local/walk.mjs)

| 路由                          | 桌面 | 手机 | 抽屉数（桌/手） | 筛选数（桌/手） |
| ----------------------------- | ---- | ---- | --------------- | --------------- |
| `overview`                    | 通过 | 通过 | 0/0             | 0/0             |
| `document-templates`          | 通过 | 通过 | 0/0             | 0/0             |
| `leads`                       | 通过 | 通过 | 0/0             | 0/0             |
| `customers`                   | 通过 | 通过 | 1/1             | 0/0             |
| `opportunities`               | 通过 | 通过 | 1/1             | 0/0             |
| `technical-requirements`      | 通过 | 通过 | 1/1             | 0/0             |
| `technical-solutions`         | 通过 | 通过 | 1/1             | 0/0             |
| `costing`                     | 通过 | 通过 | 0/0             | 0/0             |
| `sales-policies`              | 通过 | 通过 | 1/1             | 0/0             |
| `quotes`                      | 通过 | 通过 | 1/1             | 0/0             |
| `credit-review`               | 通过 | 通过 | 1/1             | 0/0             |
| `contracts`                   | 通过 | 通过 | 0/0             | 0/0             |
| `sales-orders`                | 通过 | 通过 | 0/0             | 0/0             |
| `order-360`                   | 通过 | 通过 | 0/0             | 0/0             |
| `receivables`                 | 通过 | 通过 | 1/1             | 0/0             |
| `collections`                 | 通过 | 通过 | 0/0             | 1/1             |
| `payments`                    | 通过 | 通过 | 2/2             | 1/1             |
| `commissions`                 | 通过 | 通过 | 0/0             | 0/0             |
| `business-risks`              | 通过 | 通过 | 0/0             | 0/0             |
| `manufacturing-master`        | 通过 | 通过 | 0/0             | 0/0             |
| `manufacturing/items`         | 通过 | 通过 | 1/1             | 0/0             |
| `manufacturing/boms`          | 通过 | 通过 | 1/1             | 0/0             |
| `manufacturing/routings`      | 通过 | 通过 | 1/1             | 0/0             |
| `material-planning`           | 通过 | 通过 | 1/1             | 0/0             |
| `production-orders`           | 通过 | 通过 | 1/1             | 0/0             |
| `procurement`                 | 通过 | 通过 | 0/0             | 0/0             |
| `procurement/suppliers`       | 通过 | 通过 | 1/1             | 0/0             |
| `procurement/rfqs`            | 通过 | 通过 | 1/1             | 0/0             |
| `procurement/purchase-orders` | 通过 | 通过 | 1/1             | 0/0             |
| `procurement/goods-receipts`  | 通过 | 通过 | 1/1             | 0/0             |
| `procurement/supplier-quotes` | 通过 | 通过 | 1/1             | 0/0             |
| `procurement/inventory`       | 通过 | 通过 | 1/1             | 0/0             |
| `quality-inspection`          | 通过 | 通过 | 1/1             | 1/1             |
| `shipments`                   | 通过 | 通过 | 0/0             | 0/0             |
| `governance/tasks`            | 通过 | 通过 | 0/0             | 0/0             |
| `governance/notifications`    | 通过 | 通过 | 0/0             | 0/0             |
| `governance`                  | 通过 | 通过 | 0/0             | 0/0             |
| `governance/organization`     | 通过 | 通过 | 0/0             | 0/0             |
| `governance/identity`         | 通过 | 通过 | 1/1             | 0/0             |
| `governance/master-data`      | 通过 | 通过 | 0/0             | 0/0             |
| `governance/numbering`        | 通过 | 通过 | 0/0             | 0/0             |
| `governance/rules`            | 通过 | 通过 | 0/0             | 0/0             |
| `governance/workflow`         | 通过 | 通过 | 0/0             | 0/0             |
| `governance/system`           | 通过 | 通过 | 0/0             | 0/0             |
| `governance/settings`         | 通过 | 通过 | 0/0             | 0/0             |
| `governance/audit`            | 通过 | 通过 | 0/0             | 0/0             |
| `governance/events`           | 通过 | 通过 | 0/0             | 0/0             |
| `ui-kit`                      | 通过 | 通过 | 0/0             | 0/0             |

## 四、范围和来源

本轮未进行生产故障注入、生产写入、外部监控盘点、完整历史时点重算、全岗位写测试、真人 UAT 或全站 WCAG 稽核。上轮系统管理 0082 实际发布及恢复的依据来自[独立的系统管理回执](system-admin-mvp.md)。本次结论仅归属明确列出的构建、测试与源码范围。

## 五、上下游专项复核与本轮实测

本轮重新获取 origin/main，仍为 `b23435eafe0197329a0c44d439aac8925828531b`，待复核初稿为 `6b179f8`。主协调在同一项目工作目录新派五个独立只读子代理。下表供从主线程的子代理活动定位原审查。此前 48×2 的走查、P1 11/11 和桌面 32 个写步骤均属于首轮，未当作本轮跨岗新验收。

| 本轮子代理             | 复核上下游                                   | 进入终稿的修改                                                                                                                                                                 |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/root/sales_chain`    | 官网转化、客户归属、技术批准、政策和报价     | J01–J03 拆出可重放转化、旧商机补链、需求准入状态差异，补标准报价员的报价来源和政策执行契约。终审区分条件审批与编制/审批/签发三岗；主协调进一步核实页面只对 APPROVED 显示签发。 |
| `/root/supply_chain`   | 订单行、MRP、采购、工单、库存、发运门禁      | J04–J08 补行分配、建议类型及可转量、手工工单边界和不可普通豁免的门禁；二审要求兼容现有需求唯一键，处理部分收货后的短交。                                                       |
| `/root/finance_chain`  | 预付放行顺序、FIFO 归属、贷项、催收与佣金    | J07/J09、T4/T6 分开预付和赊销、客户净余额和订单累计开票；二审补结构化付款计划、明确按 accountingPeriod 汇总计提。                                                              |
| `/root/platform_chain` | 通用流程与领域审批、文件签署、附件、出站事件 | J03/J10 区分商业签署证据、文件签署、排队回执、实际送达和附件对象授权。二审核对这些边界与现行装配。                                                                             |
| `/root/journey_audit`  | 同一对象跨页移交、原子岗位和浏览器验收       | J03/J06 记录选项不联动、合同/订单岗依赖商机全集、检验来源自由输入；T1–T7 要求换岗后凭同一真实回执继续。终审补转化单事务、并发及晚失败判据，区分成功记录和拒绝审计。            |

**主协调独立运行的证据**

1. **七个现有 PostgreSQL 集成文件共 33/33。** risk 9、shipment 8、commission 8、mrp-source 3、commercial 2、qtc 2、collection 1。走项目的隔离 PG 测试入口直接运行这七个文件。覆盖现行正负合同，例如自动核销、独立放行审批、来源校验和风险事件；没有把未来的订单行分配或定向核销计为通过。[核销测试](../../apps/api/test/qtc-postgres.integration.test.ts) · [MRP 测试](../../apps/api/test/mrp-source-postgres.integration.test.ts) · [发运测试](../../apps/api/test/shipment-postgres.integration.test.ts)
2. **贷项联动用正常仓储命令实测。** 在随机 schema 依次运行现行 82 条迁移，建一租户、团队、员工和客户。调用 postAr 创建同一客户两笔 CNY 单据（到期日均为 2025-06-01，发票 100、贷项 30，均无 salesOrderId）；intakePayment 登记 40，reconcile 按 paymentId 执行。余额视图回读发票 60.000000、贷项 30.000000。summarizeAr 实际得到 openCount=2、outstandingAmount=90.000000、overdueCount=2、overdueAmount=90.000000。以该贷项开放项 ID 调用 createCase，仓储成功返回催收案件 ID。测试结束回收该 schema。目标净应收 30 是方案的独立期望；发运对关联订单贷项的影响属于 SQL 静态发现，待用 T6 另验。[测试夹具范式](../../apps/api/test/collection-postgres.integration.test.ts#L73) · [汇总](../../apps/api/src/qtc-read-repositories.ts#L137) · [发运门禁](../../packages/database/migrations/0051_shipment_sales_order_source_compatibility.sql#L11)
3. **默认岗位模板在真库只读核对。** 对 atomic_role_template_permissions 与 permissions 按角色和 capability 联查。报价编制员具有 quote:create 和 sales-policy:read，缺 ctr:read、sales-policy:evaluate；合同专员具有 contract:revise、订单专员具有 sales-order:create，均缺 opportunity:read。发运申请员具有 shipment:request，缺订单、生产和追溯读权；投诉登记员具有 complaint:create，缺 customer:read。结论是模板授权和当前前端读取依赖不闭合。未用这五岗逐一重跑浏览器；用户自行组合的角色以实际 grants 为准。[模板定义](../../packages/database/migrations/0046_atomic_business_role_catalog.sql#L67) · [报价提交](../../apps/web/src/commercial/console/quote-console.tsx#L439) · [商机加载](../../apps/web/src/commercial/store/load-opportunities.ts#L7)
4. **方案验收与发布范围。** J01–J10 是拟实施的交接合同，T1–T7 是交付判据。首轮管理员浏览器、既有 33 例和两项专项量测均不能替代同一张新单的跨岗实跑。未验证真实用户、生产发送渠道、正式财务结账或生产发货。方案中的目标接口与状态仍需在实施批次验收。

## 六、分阶段实施方案终审

2026-12-02 重新获取远端 main 为 `b23435e`，送审计划为 `5f96fe3`。主协调在本项目内向六个独立子代理派工。以下为本轮源码与设计复核；前两轮数据库和浏览器实跑的环境及结果分别见上文。新业务包的 T1–T7 在实施后执行。

| 独立子代理     | 源码或设计证据                                                                                                                                                                                                                                     | 已修入工作包的结果                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| sales_chain    | [岗位定义](../../packages/database/migrations/0046_atomic_business_role_catalog.sql#L68)、[报价表单](../../apps/web/src/commercial/console/quote-console.tsx#L443)、[应收列表](../../apps/api/src/routes/fastify/ar-open-items.ts#L216)            | 1A 先交已认领询盘的最小投影；1B 用受控报价命令评估政策；1D 分开户建约、签署和释放订单；1E 首次开放即限制字段检索。 |
| finance_chain  | [原放行金额比较](../../packages/database/migrations/0051_shipment_sales_order_source_compatibility.sql#L10)、[核销分配](../../apps/api/src/qtc-repositories.ts#L872)                                                                               | 1D/1F 固定签约基数、原币、累计阶段和六位门槛，加相邻最小单位和跨币种负例。T4 增加目标单可核销的发票前置。          |
| supply_chain   | [成本数据库守卫](../../packages/database/migrations/0048_actual_manufacturing_cost.sql#L39)、[发运守卫](../../packages/database/migrations/0050_shipment_release_logistics_pod.sql#L92)、[实物规则](../productization/batch4-shipping-contract.md) | 2C 同改计价与费率守卫；2E/2F 明确出库和发车重核点。T2–T5 使用三条有实际检验和出库凭证的整卷，退回指向原票原卷。    |
| platform_chain | [流程启动](../../apps/api/src/platform-repositories.ts#L1166)、[附件解析](../../apps/api/src/server.ts#L70)、[发布材料门禁](../../.github/workflows/release.yml#L186)、[兼容验证](../../scripts/application_release.py#L404)                       | 3D 为支持的对象补流程授权校验。兼容恢复构建与新 schema 的实际读写演练进入每个含迁移发布批的前置条件。              |
| journey_audit  | [岗位套件](../../tests/e2e/production-role-uat.spec.ts#L246)、[本地种子](../../scripts/e2e-local/bootstrap.mjs#L55)、[CI 命令](../../package.json#L39)                                                                                             | M0 定义整套存续的合成岗位夹具，M4 独立于全量 CI 实跑两视口同单跨岗的七组样单，缺夹具或跳过不能通过。               |
| coverage       | [设计问题及交接合同](../tasks/all-modules-mvp-review-2026-12-01.md)、[逐项派工与验收索引](../tasks/all-modules-mvp-implementation-2026-12-02.md#逐项派工与验收索引)                                                                                | 为每个 F/J/D 指定详细工作包及 T 场景，写明跨包的金额、冻结 BOM、投诉追溯与唯一出库验收。                           |

主协调在授权范围内选定 D4 比例门槛按签约总额计算、正金额向上取六位，与报价行截断及制造成本舍入分别验收。计划以当前无真实业务人员为前提；开发期交付证据、正式发布回执和将来真人试用分别记录。

CI 专项由 coverage、journey_audit、platform_chain 再次独立复核。覆盖率门禁和新旧路由对照有各自的保护范围；固定种子的 P1、模拟响应的组件测试、岗位导航均不能代替新单真写。生产计划支持前缀比较，但传输/恢复白名单仍限 81/82，演练收集要求正好 82，首条新 SQL 需同步更新。现行 workflow 的作业及依赖有精确钉定，分支保护是否已配置未查询。纳入[旧测试处置与发布控制切换](../tasks/all-modules-mvp-implementation-2026-12-02.md#重构时如何接管旧测试)。
