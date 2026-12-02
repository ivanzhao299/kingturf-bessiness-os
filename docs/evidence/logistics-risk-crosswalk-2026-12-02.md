# 物流历史 PG 风险与当前实现覆盖对照（2026-12-02）

本文将旧发货 PG 套件的八项保障逐项映射到当前物流模型，区分代码已就绪、已实跑和仍缺的证据。旧基线为 `4ba87f2`，原测试见 `output/mvp-work/logistics-history/apps/api/test/shipment-postgres.integration.test.ts`；旧测试说明见 [`harness-stage5-test-map-2026-10-17.md` §A](harness-stage5-test-map-2026-10-17.md)。该旧 checkout 的 8/8 结果只说明旧模型测试通过，不作为当前链验收。

## 风险对照

| #   | 历史风险及旧行为                                                                                         | 当前模型中的对应保障                                                                                                                                                                     | 当前证据 / 状态                                                                                                                                                                                                                                                  |
| --- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 列表、详情、键集分页、计数及跨租户 404。旧测试覆盖默认列表与详情、追加筛选分页及租户边界。               | T5 实际浏览器 helper 读取第一页、游标第二页、摘要和详情，并核对详情的销售行 ID；当前 PG 来源测试还覆盖 GROUP 租户隔离及 SELF/TEAM 拒绝。                                                 | helper 已写：`tests/e2e/mvp-journeys/helpers/logistics-shipment.ts` 的 `shipment.read-list-detail-page`；PG 已实跑 `shipment-provenance-postgres.integration.test.ts` 3/3。双视口 helper 尚未实跑；当前 PG 尚未替代旧的 HTTP 跨租户详情 404 断言。**部分覆盖**。 |
| 2   | POD 必填校验与有效 POD 写入。旧链要求缺少收货人、时间或凭证时不留 DELIVERED 状态，再以完整字段真实签收。 | T5 对已真实 DISPATCHED 运单先提交缺失签收字段的 POD，要求 409 且不写 DELIVERED；随后对三票提交有效 POD，并检查真实回执。                                                                 | `shipment.reject-incomplete-pod` 与 `shipment.pod` helper 已实现；浏览器尚未实跑。**待浏览器验收**。                                                                                                                                                             |
| 3   | 失败门禁仅留 audit-only 申请，不能创建发运事件或 outbox。                                                | 业务模型已改为失败门禁直接拒绝申请，不保留 audit-only 的失败请求记录。T3 隔离时的真实请求拒绝经受限 handoff 关联到 T5；T5 oracle 要求失败期间没有放行请求。                              | `logistics-handoff.ts` / `logistics-shipment.ts` 已实现 T3→T5 精确关联；当前真实 PG 来源测试未覆盖质量失败的发运拒绝，T3/T5 双视口尚未实跑。旧 audit-only 数量预期不适用于新语义。**待本轮运行验证**。                                                           |
| 4   | 例外必须异人审批后放行；Order360 只展示获准的真实 shipment/POD 来源。                                    | 正常全绿链使用申请人和仓库放行岗位分离；T7 按 T5 返回的实际 shipment、行、卷、POD 回查交付来源。该链不伪装成旧的例外审批链。                                                             | T5 返回真实对象 ID；T7 helper 精确查询代码已由独立复核确认，但 T7 browser 未实跑。当前 PG 的窄 scope / GROUP 测试已通过；正常异人岗位链和 Order360 正向投影仍待全链浏览器验收。**部分覆盖**。                                                                    |
| 5   | 拒绝申请为终态；重复业务申请冲突，不宣称为成功重放。                                                     | 新增真实重复释放探针：已 RELEASED 申请再次用新幂等键释放必须 409；核验 release ledger 仍只有原两条事件、唯一 RELEASED 事件及成功审计数不变。旧模型的“重复申请 23505”不是同一个幂等契约。 | helper `shipment.reject-terminal-release-replay` 与 manifest 已对齐；独立复核认为断言成立。浏览器尚未实跑；新模型重复申请的独立 PG 负例尚未增加。**部分覆盖**。                                                                                                  |
| 6   | COMPANY/GROUP 租户隔离，窄 scope 不可读写。                                                              | 真实 PG 测试验证 GROUP 读取只返回本租户结果，foreign tenant 为空，SELF/TEAM 被拒；来源无行映射时不允许请求发运，并核对无 request/event/audit 写入。                                      | `shipment-provenance-postgres.integration.test.ts` 3/3 已实跑；测试位于 `:153–215`。当前负例主要检查仓储入口，HTTP 详情 404 和 foreign write 拒绝尚未完整迁移。**部分覆盖**。                                                                                    |
| 7   | 直接篡改正向 gate snapshot 仍必须由数据库独立拒绝。                                                      | T5 helper 在真实销售申请图上尝试直接插入付款 `eligible=false` 的伪造快照；要求 DB 触发器拒绝且 request、audit、outbox 均为零。                                                           | `verifyForgedGateRejected` 已实现并绑定 `shipment.request-roll` 断言；随 T5 浏览器实际执行前，当前报告不把它记作实跑。另有付款门禁 / 行来源真 PG 测试，不替代此伪造快照负例。**待实跑**。                                                                        |
| 8   | 插入 shipment 后，初始事件幂等键冲突必须使整笔事务回滚；各表计数不增，新键可成功。                       | 当前确认运单与发车事件由新事务路径创建；本轮尚无对应的 late-conflict 真 PG 故障注入，不能从正常 dispatch 或 warehouse 并发覆盖推断其原子性。                                             | 旧测试在 `4ba87f2` 通过；当前 shipment PG 文件尚无等价失败注入与 fresh-key recovery。**未覆盖，当前阻断**。                                                                                                                                                      |

## 本轮实际执行范围

本次对仓储代码压平后，真实隔离 PG 已运行：

- `quality-postgres.integration.test.ts`：11/11。
- `shipment-postgres.integration.test.ts`、`shipment-credit-expiry-postgres.integration.test.ts`：6/6。
- `shipment-payment-gate.test.ts`、`shipment-request-route-contract.test.ts`：4/4；`quality-route-contract.test.ts` 与这两组共同运行：1314/1314。
- API TypeScript build、目标 ESLint、Prettier、`structure-gate`、迁移测试 62/62 均通过；`structure-gate` 最终强制违规 0，G5 限期豁免 0。

一次将质检、shipment 来源和信用到期套件合并运行时，质检套件出现 `Owned SEC010 API exited`；将质检 PG 套件独立重跑后 11/11 通过。该并行运行失败不计入通过，也不据此推断业务失败。

当前双视口浏览器未运行，因此表中 helper 已实现的项目都仍是“待浏览器验收”。T2 opening-stock seed 已有修复报告，需由全链 runner 实际复验后更新本表；不得用 seed lint/TypeScript 通过替代浏览器结果。第 8 项须新增当前模型的独立 PG 故障注入，不能沿用旧 checkout 的 8/8 结论。

新版独立 10 单位商品订单、7/3 卷及同卷并发确认由 `shipment-capacity-postgres.integration.test.ts` 实际验证。同一 7 单位出库单只能得到一张 7 单位运单，获胜命令的事件、审计和 outbox 绑定执行人，另一命令的写集为零。去重后来源/租户检查归入 `shipment-postgres.integration.test.ts`。两文件在隔离 PG17 共 4/4；T5 晚失败回滚需同一业务链的实际浏览器回执。
