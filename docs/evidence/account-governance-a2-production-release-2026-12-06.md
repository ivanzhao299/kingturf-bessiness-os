# A2 管理连续性零迁移生产发布回执

2026 年 12 月 6 日 **17:05:57** 完成生产应用切换，业务版本为 `19a9ef25320afd39642e697e9a48c766ec9c86fa`。17:07:15 正式回执作业完成并上传机器回执。本页时间均为新加坡时间（UTC+08:00）。 [正式发布运行](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47629098977)

## 授权与发布控制

项目负责人批准发布 `19a9ef25`，迁移后缀为 `[]`。生产锁内须核对前序 `ba60b89e` 和 105 条迁移登记。授权于 15:31:52 登记，执行窗口至 21:31:52。固定控制 `3df9afe1a611470f7276a6450e0582467f120e44` 的 `quality` 和 `Required merged-tree quality and journey summary` 均通过，随后于 16:40:29 启动修复后的正式发布工作流。 [授权 PR #108](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/108) · [固定控制 CI](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47626155368) · [quality](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47626155368/job/146007953433) · [合并树汇总](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47626155368/job/146016688649) · [回执修复 PR #107](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/107)

| 发布身份 | 完整提交                                   |
| -------- | ------------------------------------------ |
| 业务版本 | `19a9ef25320afd39642e697e9a48c766ec9c86fa` |
| 生产前序 | `ba60b89ec040eb845e4d2880ac112037a41bd0c3` |
| 固定控制 | `3df9afe1a611470f7276a6450e0582467f120e44` |
| 兼容恢复 | `9bbc442ead704cd7c72909a20522a2a5e0d154e9` |

归档时主分支已合入 PR #106，手册随该 PR 更新为 8 个 Unicode 码点。生产按本次授权运行 `19a9ef25`，该制品执行的下限为 15 个 Unicode 码点。 [PR #106](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/106) · [生产候选的密码规则](https://github.com/ivanzhao299/kingturf-bessiness-os/blob/19a9ef25320afd39642e697e9a48c766ec9c86fa/packages/types/src/index.ts#L153)

## 生产执行与验收

- 17:04:15 锁内前置核对通过。实际运行版本和部署标记均为 `ba60b89e`，105 条迁移登记与候选清单逐项匹配，迁移计划为 `FULLY_MATCHED`，待执行项为空。工作流跳过迁移。切换后，105 条登记的名称、校验和及登记时间仍与锁内记录逐项一致。 [部署作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47629098977/job/146023613871)
- 同一对获批 OCI 通过桌面与移动 T1–T7 共 14 个场景、J04 共 2 个场景和账号自助共 10 个场景。候选迁移和运行时演练、兼容恢复和生产写闸校验均通过。生产联合备份包含数据库、附件和配置，并完成隔离库恢复验证。切换后写闸已停用。
- 17:09:13 独立只读复核确认实际 API 和 Web 容器健康，运行镜像同获批 OCI 摘要一致。公网健康、就绪和版本均返回 HTTP 200，分别确认 `ok`、`ready` 和 `19a9ef25`。48 个应用文件及根路径共 49 个公开路径和原 Web OCI 逐字节匹配。正式 `post` 从同次部署工件复核 Web 证据及摘要，与独立复算一致。 [生产版本端点](https://erp.kingturf.cn/version) · [部署原始工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47629098977/artifacts/15980075875)

| 生产镜像 | OCI SHA-256                                                               |
| -------- | ------------------------------------------------------------------------- |
| API      | `sha256:3699a1d030647a94e75122259e1e5a283538244bf18e3d79875ca5b023c57bbf` |
| Web      | `sha256:22380c347b387e4d49ff2522cb6905f008f1d8697dce1aeb0034862b60d4c844` |

## 正式机器回执

回执工件 ID 为 `15980420277`，原始 ZIP SHA-256 为 `2bddd74267a9b37c1563e1ed5152d6a41eae4a14d9f0c3fcec76648248d3aa63`。工件内 `release-receipt.json` 的 SHA-256 为 `dd4136317d40f2d6dfdacd2302915b0e234f00fbe2c2cee4a8274586547bfa88`。以下保存工件原始 JSON 内容，含末尾换行。 [正式回执作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47629098977/job/146024478780) · [GitHub Actions 原始工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47629098977/artifacts/15980420277)

<details>
<summary>release-receipt.json 原文</summary>

```text
{"accountSelfServiceBindingSha256": "9579bb957ee34f8d98ccbf01d814e34fb8503654263c38d2de1564e4588c8ca7", "accountSelfServiceJourneyViewports": 10, "accountSelfServiceReportSha256": "1456113bb839ab5db68b4bbaf158c8b778ff93ff0d7d89dbe14f214b35cc0ac5", "candidate": {"apiDigest": "sha256:3699a1d030647a94e75122259e1e5a283538244bf18e3d79875ca5b023c57bbf", "commitSha": "19a9ef25320afd39642e697e9a48c766ec9c86fa", "manifestSha256": "52adc30453c97a56226654b5c9d34bb6da0216ace9c1cb7105a2ee60715194c9", "runId": "47629098977", "webDigest": "sha256:22380c347b387e4d49ff2522cb6905f008f1d8697dce1aeb0034862b60d4c844"}, "candidateRehearsalSha256": "ee850fe4b23ab2a47f2d493cca6999f00bff9ce91e87ef321caa7448e67f493f", "compatibleRecoverySha": "9bbc442ead704cd7c72909a20522a2a5e0d154e9", "controlSha": "3df9afe1a611470f7276a6450e0582467f120e44", "deploymentEvidenceArtifact": "application-recovery-evidence", "j04EvidenceSha256": "62487bfb9a3f3d032fcd2dda11f48b73c7f0753e7945ce5533f5dd67261ae161", "m4JourneyViewports": 14, "m4ReportSha256": "08fd5e143c1c40725025a567ec83346c1a4b15608ab786cc2548bb2bb672c28e", "migrationPrefix": {"candidateLastMigration": "0105_employee_preferred_name.sql", "candidateMigrationCount": 105, "sourceSha": "ba60b89ec040eb845e4d2880ac112037a41bd0c3", "startMigrationCount": 105}, "migrationSummary": "skipped (registry already FULLY_MATCHED at 105 migrations)", "publicWebMatchedPaths": 49, "publicWebStaticSha256": "7d799ab929e8fb2c969156f4279606d3358bcc0f1227e556463784a44e2b45f8", "runtimeRehearsal": {"databaseDownAlertedAndRecovered": true, "productionAccessed": false, "queueAndLatencyAlertedAndRecovered": true}, "schemaVersion": 1, "webStaticManifestSha256": "442e4f0268d8c679dabf12dc83da634602f00fe613cb2613a77986cb66987d74", "workflowRunId": "47629098977"}
```

</details>
