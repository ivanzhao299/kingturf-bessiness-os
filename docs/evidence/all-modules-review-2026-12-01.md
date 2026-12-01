# 全系统独立审查与隔离验收记录

日期 2026-12-01，源代码为远端 main 的 `b23435eafe0197329a0c44d439aac8925828531b`。以下是本轮实际运行结果，配套[完整版提案](../tasks/all-modules-mvp-review-2026-12-01.md)。从已发布的 `69d8115` 到本基线，Git 差异只含文档与发布回执。走查使用已有 production 构建，47 个应用文件逐个 SHA-256 与上一轮已验收清单一致，构建目录额外含 Vite 内部 manifest。浏览器、API、PostgreSQL 均在本地隔离环境，账号和业务数据为合成数据。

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
