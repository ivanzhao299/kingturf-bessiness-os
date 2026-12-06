# D1 员工工作流生产发布回执

2026 年 12 月 6 日 **19:38:52** 完成生产应用切换，业务版本为 `6409feac67eda7697a39a85ce979af7a4ca747ef`。19:40:08 正式回执作业完成并上传机器回执。本页时间均为新加坡时间（UTC+08:00）。 [正式发布运行](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47641514603)

## 授权与发布控制

项目负责人批准发布 `6409feac`，仅追加 `0106_workflow_source_version_bindings.sql`，密码下限为 15 个 Unicode 码点。生产锁内须核对前序 `19a9ef25` 和 105 条迁移登记。授权于 18:07:51 登记，执行窗口至 2026-12-07 00:07:51。固定控制 `04fa879d6ceb23b4afe780051b771838c761943d` 的 `quality` 和 `Required merged-tree quality and journey summary` 均通过，随后于 19:01:08 启动修复后的正式发布工作流。 [授权 PR #110](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/110) · [固定控制 CI](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47639909439) · [quality](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47639909439/job/146051678984) · [合并树汇总](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47639909439/job/146056202139) · [回执修复 PR #107](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/107)

| 发布身份 | 完整提交                                   |
| -------- | ------------------------------------------ |
| 业务版本 | `6409feac67eda7697a39a85ce979af7a4ca747ef` |
| 生产前序 | `19a9ef25320afd39642e697e9a48c766ec9c86fa` |
| 固定控制 | `04fa879d6ceb23b4afe780051b771838c761943d` |
| 兼容恢复 | `4efc4ccc3bb2686632c5bf613d502d865ecc4d25` |

主分支手册随 PR #106 更新为 8 个 Unicode 码点。正式运行的 `6409feac` 与兼容恢复 `4efc4ccc` 均按授权执行 15 个 Unicode 码点下限。 [PR #106](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/106) · [生产候选的密码规则](https://github.com/ivanzhao299/kingturf-bessiness-os/blob/6409feac67eda7697a39a85ce979af7a4ca747ef/packages/types/src/index.ts#L153)

## 生产执行与验收

- 19:35:49 锁内前置核对通过。实际运行版本与部署标记均为 `19a9ef25`，105 条登记匹配获批前缀，计划为 `MATCHED_PREFIX_PENDING`，唯一待执行项为 0106。19:36:55 登记 `0106_workflow_source_version_bindings.sql`，SQL SHA-256 为 `0114fdfffdfcb832a98e2314986f64d1f363ff97cbd8734fc6dc61bc97912165`。迁移复核达到 106 条且 `FULLY_MATCHED`。切换后原 105 条登记的名称、校验和、登记时间逐项一致。迁移作业原始日志 SHA-256 为 `55771457a63b1a697ba83398ebe9c59ee148b6e4a7c11ca5dcd2b2297d8199b6`。 [部署作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47641514603/job/146066585621) · [原始迁移工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47641514603/artifacts/15985522848)
- 同一对获批 OCI 通过桌面与移动 T1–T7 共 14 个场景、J04 共 2 个场景和账号自助共 10 个场景。候选迁移和运行时演练、兼容恢复和生产写闸校验均通过。生产写闸阻止写请求，在途任务核对为零。迁移前的联合备份完成隔离恢复，恢复库核对为 105 条。应用切换后写闸已停用。
- 19:42:11 独立只读复核确认实际 API 和 Web 容器健康，运行镜像同获批 OCI 摘要一致。公网健康、就绪和版本均返回 HTTP 200，分别确认 `ok`、`ready` 和 `6409feac`。48 个应用文件及根路径共 49 个公开路径和原 Web OCI 逐字节匹配。正式 `post` 从同次部署工件复核 Web 证据及摘要，与独立复算一致。 [生产版本端点](https://erp.kingturf.cn/version) · [部署原始工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47641514603/artifacts/15985832038)

| 生产镜像 | OCI SHA-256                                                               |
| -------- | ------------------------------------------------------------------------- |
| API      | `sha256:63af238cdfacb94bd65c91e01c02ec42072898415d23e1be5d636a484099bc05` |
| Web      | `sha256:01aa54793632165308cd5d67c03c03e17ebcb0647bc9f5e67ca73c2e9cdcfa68` |

## 正式机器回执

回执工件 ID 为 `15985527141`，原始 ZIP SHA-256 为 `ee53a4e7b165656f518d4b0f179a061df22c6f9d8f26bb7dc0344b7e3f97eea9`。工件内 `release-receipt.json` 的 SHA-256 为 `65386e17cc3845788cc155112f235ee045876f398d736c83531ccdcf818ff6ed`。以下保存工件原始 JSON 内容，含末尾换行。 [正式回执作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47641514603/job/146067821328) · [GitHub Actions 原始工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47641514603/artifacts/15985527141)

<details>
<summary>release-receipt.json 原文</summary>

```text
{"accountSelfServiceBindingSha256": "b662349277dd35d6da71cf706020593748c7f72b8b1631cd4ef0b905dda69246", "accountSelfServiceJourneyViewports": 10, "accountSelfServiceReportSha256": "5d61695f86563b14b2ba15629e270291f0cc571c096af9b526d89923fc687c78", "candidate": {"apiDigest": "sha256:63af238cdfacb94bd65c91e01c02ec42072898415d23e1be5d636a484099bc05", "commitSha": "6409feac67eda7697a39a85ce979af7a4ca747ef", "manifestSha256": "361ed79a81384ee2937a1fe8211e9607eb299c30bbdd4d06f6e5a885342d4249", "runId": "47641514603", "webDigest": "sha256:01aa54793632165308cd5d67c03c03e17ebcb0647bc9f5e67ca73c2e9cdcfa68"}, "candidateRehearsalSha256": "516c3aa9f59908fdb620b322d74af108a5fdfdbe12b7a7f92ba23ed8dc935138", "compatibleRecoverySha": "4efc4ccc3bb2686632c5bf613d502d865ecc4d25", "controlSha": "04fa879d6ceb23b4afe780051b771838c761943d", "deploymentEvidenceArtifact": "application-recovery-evidence", "j04EvidenceSha256": "a3b05ef409526b2da41386af0a8c77f3769bfb31c3972839421fdeb7a0a58e94", "m4JourneyViewports": 14, "m4ReportSha256": "b0bd5fbd75db978691aca41f4c14eb72e56f7d5c7dd4bdbdf374d4064387d2ac", "migrationPrefix": {"candidateLastMigration": "0106_workflow_source_version_bindings.sql", "candidateMigrationCount": 106, "sourceSha": "19a9ef25320afd39642e697e9a48c766ec9c86fa", "startMigrationCount": 105}, "migrationSummary": "applied 1 migration(s): 0106_workflow_source_version_bindings.sql", "publicWebMatchedPaths": 49, "publicWebStaticSha256": "ae8e537ba46272ef45f45bcaeedf770530eb64850329677cfb1b9ffc8a40b9f7", "runtimeRehearsal": {"databaseDownAlertedAndRecovered": true, "productionAccessed": false, "queueAndLatencyAlertedAndRecovered": true}, "schemaVersion": 1, "webStaticManifestSha256": "d9f32b1e31ca006c5292793180e80c0565313924813a7b6b1105a7336c58d7f7", "workflowRunId": "47641514603"}
```

</details>
