# MVP 3B 深页分页验收（2026-12-02）

## 验收范围

使用仓库的本地 Playwright 栈、独立临时 PostgreSQL 数据库和浏览器真实登录，验收员工身份目录、客户、商机与在线业务文档的深页翻页。浏览器视口为桌面 1440×900 和移动 390×844。临时记录由本批 runner 创建在唯一的 `kingturf_test_3b_*` 数据库中，测试结束由 runner 清理；不触碰共享或生产数据库。

新增可复跑入口 `pnpm journey:3b:directory`，实现位于 `scripts/e2e-local/run-3b-directory.mjs`，浏览器断言位于：

- `tests/e2e/mvp-journeys/3b-directory.spec.ts`
- `tests/e2e/mvp-journeys/3b-commercial-documents.spec.ts`

测试账号来自仓库受控的本地 E2E 管理员配置。应用通过真实登录 session、路由鉴权与 PostgreSQL 仓储访问数据；业务样本的租户归属取自该 session 对应员工的公司，授权查询范围为该账号的公司级权限。

## 结果

最终真浏览器批次：4/4 通过，耗时 51.9 秒。桌面与移动均覆盖下列断言。

| 模块         | 临时数据量 | UI 翻页        | 深页断言                      | 重复/漏项           |       最终 DOM |
| ------------ | ---------: | -------------- | ----------------------------- | ------------------- | -------------: |
| 员工身份目录 |     10,000 | 3 页，每页 100 | 第 9、101、201 条可见         | 前 300 条连续且唯一 |         100 行 |
| 客户         |        250 | 5 页，每页 50  | 第 201 条为 `MVP3B-CUST-0201` | 250 条唯一          |         250 行 |
| 商机         |        250 | 5 页，每页 50  | 第 201 条为 `MVP3B-OPP-0201`  | 250 条唯一          |         250 行 |
| 在线业务文档 |        210 | 26 页，每页 8  | 第 201 条为 `MVP3B-DOC-0201`  | 已加载 208 条均唯一 | 208 个文档按钮 |

变更筛选后，员工目录回到第一页并只返回匹配项。客户和商机使用普通控制台的“继续加载”操作；文档使用商机路由中的“已保存在线文档”搜索及“继续加载”。断言覆盖真实页面响应、游标存在、每页长度、连续序号、记录唯一性和最终可见记录，不通过直接调用 API 替代 UI 翻页。

员工目录 20 次“上一页／下一页”往返响应采样（每视口各 20 次）本轮结果：

| 视口 |       P50 |       P95 |
| ---- | --------: | --------: |
| 桌面 | 258.70 ms | 281.67 ms |
| 移动 | 256.62 ms | 288.90 ms |

这些是本机隔离栈中从点击分页到 API 响应完成的浏览器观测，不是生产负载 SLA。

## 真实仓储 SQL 计划

基准不是手工重写 SQL：runner 包装实际的 `PostgresAuthorizationRepository` 数据库 query 端口，从 `listUserAccessProfiles` 第二页调用中捕获生产仓储发出的 SQL 及绑定参数，再对同一 SQL/参数执行 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`。筛选、员工号排序、公司范围和上一页游标均来自真实的第二页仓储请求。前端页长为 100；仓储用 `LIMIT 101` 取一条 lookahead 判断是否存在下一页，API 页面最多返回 100 条。

最终基准样本：10,000 名员工，Planning Time 0.643 ms，Execution Time 2.279 ms，计划顶层 `Limit` 实际读取 101 行，630 shared hit blocks、0 shared read blocks。扫描使用员工公司/员工号唯一索引以及会话、角色授权和数据范围相关索引；不包含生产流量和冷缓存情形。

## 验收中发现并修复

商机页切换到列表视图时，真实浏览器触发刷新并报 `Cannot read properties of undefined (reading 'api')`。根因是 `apps/web/src/commercial/console-entry.ts` 解构 `controller.loadOpportunityPage` 后作为裸函数调用，丢失控制器实例的 `this`。改为通过闭包调用 `controller.loadOpportunityPage(...)` 后，商机筛选、连续翻页和 201 深页断言在桌面及移动端通过。

## 验证限制

该基准证明的是本地受控 fixture 与公司级 E2E 管理角色下的分页正确性和仓储查询计划。它不代表生产数据规模、受限部门/个人数据范围下的延迟，也不测量生产并发、冷缓存和网络链路。员工 10,000 条查询的计划包含 authorization joins；在本轮当前角色和 scope 下实测，不外推其他授权组合。
