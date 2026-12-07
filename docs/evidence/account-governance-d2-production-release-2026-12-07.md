# D2 报价审批与订单衔接零迁移生产发布回执

2026 年 12 月 7 日 **08:40:15** 完成生产应用切换，业务版本为 `e6ac881c50cb65e90d31814e3b7bc76c60d0b279`。08:41:17 正式回执作业完成并上传机器回执。本页时间均为新加坡时间（UTC+08:00）。 [正式发布运行](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47720172037)

## 授权与发布控制

项目负责人批准发布 `e6ac881c`，迁移后缀为 `[]`，密码下限为 15 个 Unicode 码点。生产锁内须核对前序 `6409feac` 和 106 条迁移登记。授权于 07:10:55 登记，执行窗口至 13:10:55。固定控制 `72c42795425f625f6457f6cc23ee1af83ebee99e` 的 `quality` 和 `Required merged-tree quality and journey summary` 均通过，随后于 08:06:24 启动修复后的正式发布工作流。 [授权 PR #112](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/112) · [固定控制 CI](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47717108559) · [quality](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47717108559/job/146295859634) · [合并树汇总](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47717108559/job/146304968647) · [回执修复 PR #107](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/107)

| 发布身份 | 完整提交                                   |
| -------- | ------------------------------------------ |
| 业务版本 | `e6ac881c50cb65e90d31814e3b7bc76c60d0b279` |
| 生产前序 | `6409feac67eda7697a39a85ce979af7a4ca747ef` |
| 固定控制 | `72c42795425f625f6457f6cc23ee1af83ebee99e` |
| 兼容恢复 | `c96688bc68b24b661112c1de224ea40d82a4c06a` |

归档时主分支已合入 PR #106，手册随该 PR 更新为 8 个 Unicode 码点。生产按本次授权运行 `e6ac881c`，该制品和兼容恢复 `c96688bc` 的下限均为 15 个 Unicode 码点。 [PR #106](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/106) · [生产候选的密码规则](https://github.com/ivanzhao299/kingturf-bessiness-os/blob/e6ac881c50cb65e90d31814e3b7bc76c60d0b279/packages/types/src/index.ts#L153)

## 生产执行与验收

- 08:38:39 锁内前置核对通过。实际运行版本和部署标记均为 `6409feac`，106 条迁移登记与候选清单逐项匹配，迁移计划为 `FULLY_MATCHED`，待执行项为空。工作流跳过迁移。切换后，106 条登记的名称、校验和及登记时间仍与锁内记录逐项一致。 [部署作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47720172037/job/146317018200)
- 同一对获批 OCI 通过桌面与移动 T1–T7 共 14 个场景、J04 共 2 个场景和账号自助共 10 个场景。候选迁移和运行时演练、兼容恢复和生产写闸校验均通过。生产联合备份包含数据库、附件和配置，并完成隔离库恢复验证。切换后写闸已停用。
- 08:42:57 独立只读复核确认实际 API 和 Web 容器健康，运行镜像同获批 OCI 摘要一致。公网健康、就绪和版本均返回 HTTP 200，分别确认 `ok`、`ready` 和 `e6ac881c`。48 个应用文件及根路径共 49 个公开路径和原 Web OCI 逐字节匹配。正式 `post` 从同次部署工件复核 Web 证据及摘要，与独立复算一致。 [生产版本端点](https://erp.kingturf.cn/version) · [部署原始工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47720172037/artifacts/16017514941)

| 生产镜像 | OCI SHA-256                                                               |
| -------- | ------------------------------------------------------------------------- |
| API      | `sha256:29e4fa36e27c2ae5a3d71d34b4b47ae3b4713f3c1cf39e7889690252b76aba15` |
| Web      | `sha256:8a83b7a972273d9a5580de8730d67ad7902c2abff2a22e10ec0f45d72eb5dcc7` |

## 正式机器回执

回执工件 ID 为 `16018926780`，原始 ZIP SHA-256 为 `d81f9123f6d686c55cb2e954247c2ab41964c6e0e19fa453d75d2c6e00d758cf`。工件内 `release-receipt.json` 的 SHA-256 为 `ce24a3f4a9e3e08f463624fe29b00c8bfef1a82c08c235eb9ae8976e29b3053d`。以下保存工件原始 JSON 内容，含末尾换行。 [正式回执作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47720172037/job/146318052028) · [GitHub Actions 原始工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47720172037/artifacts/16018926780)

<details>
<summary>release-receipt.json 原文</summary>

```text
{"accountSelfServiceBindingSha256": "8c6d7b5e9a31042e20317b0979a01fdee5210e2c08013518d07ad4d769757381", "accountSelfServiceJourneyViewports": 10, "accountSelfServiceReportSha256": "4a719e810f2354e5f8c670118b39cdcdf237e33ac9c125fbf6c8b980c7b761d3", "candidate": {"apiDigest": "sha256:29e4fa36e27c2ae5a3d71d34b4b47ae3b4713f3c1cf39e7889690252b76aba15", "commitSha": "e6ac881c50cb65e90d31814e3b7bc76c60d0b279", "manifestSha256": "6659e446de3eaef09ed9a983f82c80acc956424a07aeaea02a5feb8dfe24205d", "runId": "47720172037", "webDigest": "sha256:8a83b7a972273d9a5580de8730d67ad7902c2abff2a22e10ec0f45d72eb5dcc7"}, "candidateRehearsalSha256": "cc0ab94359636aafc24252f4741f658d20df4a4110ee665b41d0424c29d24d48", "compatibleRecoverySha": "c96688bc68b24b661112c1de224ea40d82a4c06a", "controlSha": "72c42795425f625f6457f6cc23ee1af83ebee99e", "deploymentEvidenceArtifact": "application-recovery-evidence", "j04EvidenceSha256": "36157121a3e98a38c2464b1de421d160d7d05cd954861f7fb7fda7d0f7d95b78", "m4JourneyViewports": 14, "m4ReportSha256": "9e761e2eebfa5c991e3701a4906aa11cbdc738a3811adeac060c9cc6b6e63568", "migrationPrefix": {"candidateLastMigration": "0106_workflow_source_version_bindings.sql", "candidateMigrationCount": 106, "sourceSha": "6409feac67eda7697a39a85ce979af7a4ca747ef", "startMigrationCount": 106}, "migrationSummary": "skipped (registry already FULLY_MATCHED at 106 migrations)", "publicWebMatchedPaths": 49, "publicWebStaticSha256": "d31d59ebe323352e20e5a2ba8388b04c200677644f721d4787d440374850927d", "runtimeRehearsal": {"databaseDownAlertedAndRecovered": true, "productionAccessed": false, "queueAndLatencyAlertedAndRecovered": true}, "schemaVersion": 1, "webStaticManifestSha256": "8ff75cb12fd5095d0987f8ffe3f4ec89f06db2374553b15e8c30ca2d2176bc8a", "workflowRunId": "47720172037"}
```

</details>
