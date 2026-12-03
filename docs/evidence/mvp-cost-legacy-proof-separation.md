# 新旧成本报价交接验收

历史成本诊断继续执行原交接用例的七项断言。固定源码 SHA-256 为 `8ce3d50454711e0b31008a2a39b47af1ccce5f9d528d35899281b47a9c91a788`。旧权限来源测试的 19 个用例体通过原有字节一致性校验。佣金字段、期间及补计权限见独立真 PostgreSQL 测试，两个套件实跑合计 23/23。

新版成本交接通过当前页面的报价入口，先冻结成本，再将同一成本决策带入报价表单。浏览器操作验证报价预选、已批准需求、方案、商机、成本决策、政策和评估回执，以及提交后返回的报价。此用例用合成 HTTP 响应验证 UI 组装的请求，业务写入由 T1 和真库契约另行核对。新版用例在 Docker Chromium 实跑 1/1，原证据工具链实跑 116/116。脚本纳入 Playwright TypeScript 检查。

- [历史交接浏览器用例](../../tests/e2e/cost-matrix-product-quality.spec.ts)
- [当前交接浏览器用例](../../tests/e2e/cost-matrix-current-handoff.spec.ts)
- [佣金字段真库契约](../../apps/api/test/commission-authorization-http-postgres.integration.test.ts)
