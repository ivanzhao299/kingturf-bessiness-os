# 治理首批零迁移生产发布回执

2026 年 12 月 6 日 **13:59:35** 完成生产应用切换，业务版本为 `ba60b89ec040eb845e4d2880ac112037a41bd0c3`。部署作业通过。14:00:35 回执作业失败，已从同次正式发布的原始工件重建回执。本页时间均为新加坡时间（UTC+08:00）。 [正式发布运行](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47613626054)

## 授权与发布控制

项目负责人批准发布 `ba60b89e`，迁移后缀为 `[]`，生产锁内必须核对前序 `811ae52c` 和 105 条迁移登记。授权于 12:37:23 登记，执行窗口至 18:37:23。固定控制 `5fca5afb79f3fd685c2e11568aaa2c4cd003977e` 的 `quality` 与 `Required merged-tree quality and journey summary` 均通过，随后于 13:33:10 启动正式发布。 [授权 PR #104](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/104) · [固定控制 CI](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47611759375) · [quality](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47611759375/job/145962802613) · [合并树汇总](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47611759375/job/145968073717)

| 发布身份 | 完整提交                                   |
| -------- | ------------------------------------------ |
| 业务版本 | `ba60b89ec040eb845e4d2880ac112037a41bd0c3` |
| 生产前序 | `811ae52c88c9371b3f36b1af2c6348f812a67e99` |
| 固定控制 | `5fca5afb79f3fd685c2e11568aaa2c4cd003977e` |
| 兼容恢复 | `9ad7dbdd2325e2894d2b7bad763b540ad41cb335` |

## 生产执行与验收

- 13:58:00 锁内前置核对通过。实际运行版本与主机部署标记均为 `811ae52c`，105 条迁移登记与候选逐项匹配，计划为 `FULLY_MATCHED`，待执行项为空。迁移阶段按计划跳过。切换后，105 条登记的名称、校验和及登记时间均与锁内记录一致。 [部署作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47613626054/job/145974669353)
- 正式候选使用同一对获批 OCI 完成桌面与移动 T1–T7 共 14 个场景、J04 共 2 个场景、账号自助共 10 个场景。候选迁移与运行时演练、兼容恢复和生产写闸校验均通过。生产联合备份包含数据库、附件和配置，并完成隔离库恢复验证。切换后写闸处于停用状态。
- 14:04:00 独立只读核对确认实际 API 与 Web 容器健康，运行镜像与下列获批 OCI 摘要和部署回执一致。公网健康、就绪和版本均返回 HTTP 200，分别确认 `ok`、`ready` 和 `ba60b89e`。48 个应用文件及根路径共 49 个公开路径和原 Web OCI 逐字节匹配。 [生产版本端点](https://erp.kingturf.cn/version)

| 生产镜像 | OCI SHA-256                                                               |
| -------- | ------------------------------------------------------------------------- |
| API      | `sha256:6c10a21fc112d03e1aba4b144044f47d7edeb000a16f972206df75ec26dab52b` |
| Web      | `sha256:3397bd82e077b75829dfdb80806d3f4f9f353f205ae1e70aea36683cc48c6b90` |

## 回执作业异常与归档

GitHub Actions 在传递作业输出时将 `web_static_evidence_sha256` 标记为可能含有密钥并丢弃。`post` 收到空值，因 Web 证据哈希断言失败而未生成回执工件。部署作业的 Web 字节校验通过，独立公网复核生成的证据 JSON 与部署工件逐字节一致。 [部署作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47613626054/job/145974669353) · [失败的回执作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47613626054/job/145975359597)

生产部署证据工件 ID 为 `15973805018`，原始 ZIP SHA-256 为 `dd93a15f439410d6417222fa3141b56f61c8d51cb4f583c7a2fd15a642bc2c55`。归档使用固定控制提交中原样提取的回执程序（SHA-256 `595603a91f609d7f3d56a1d18bc9f494ef256bdabf11702359e6bd042d0baa58`），以原始工件和独立对账相同的 Web 证据摘要补齐该输入，在本地通过原回执程序的全部断言。期间只读访问生产。重建的 `release-receipt.json` SHA-256 为 `4e723e955bd4d391e28960a8bc0e92c523f8d3c2d019e247b8fcf34a4af5f5c8`，以下保留其内容，含末尾换行。 [GitHub Actions 原始部署工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47613626054/artifacts/15973805018)

<details>
<summary>重建的 release-receipt.json</summary>

```text
{"accountSelfServiceBindingSha256": "432236fedba8bf36af31071579bf3da0f770118b5998c894d03954f0167656b7", "accountSelfServiceJourneyViewports": 10, "accountSelfServiceReportSha256": "a6b01c5ca6a32838d80b64bbdc0440e1481f4665379c24f09bd6428a889d8e78", "candidate": {"apiDigest": "sha256:6c10a21fc112d03e1aba4b144044f47d7edeb000a16f972206df75ec26dab52b", "commitSha": "ba60b89ec040eb845e4d2880ac112037a41bd0c3", "manifestSha256": "52adc30453c97a56226654b5c9d34bb6da0216ace9c1cb7105a2ee60715194c9", "runId": "47613626054", "webDigest": "sha256:3397bd82e077b75829dfdb80806d3f4f9f353f205ae1e70aea36683cc48c6b90"}, "candidateRehearsalSha256": "3b9ee0b58ecee5e9b0b48079fb0fa56baead1ef020df0ec0ae91c5e5970bf980", "compatibleRecoverySha": "9ad7dbdd2325e2894d2b7bad763b540ad41cb335", "controlSha": "5fca5afb79f3fd685c2e11568aaa2c4cd003977e", "deploymentEvidenceArtifact": "application-recovery-evidence", "j04EvidenceSha256": "7a1600d8c62732d4a136d24e8f8859f5ec5963048d9879554e4013534b3ec0aa", "m4JourneyViewports": 14, "m4ReportSha256": "fd4c110a0fe25c9a36f48fd55aa92a24eda7530a91f14e9271629211f9143acf", "migrationPrefix": {"candidateLastMigration": "0105_employee_preferred_name.sql", "candidateMigrationCount": 105, "sourceSha": "811ae52c88c9371b3f36b1af2c6348f812a67e99", "startMigrationCount": 105}, "migrationSummary": "skipped (registry already FULLY_MATCHED at 105 migrations)", "publicWebMatchedPaths": 49, "publicWebStaticSha256": "2edb7afce8eba6b82268bc3b9833ccd749d4907b07cba23a34d42bfca87b179a", "runtimeRehearsal": {"databaseDownAlertedAndRecovered": true, "productionAccessed": false, "queueAndLatencyAlertedAndRecovered": true}, "schemaVersion": 1, "webStaticManifestSha256": "64f0f9d752d6c71147bbab7fcc22351e47eeec1b456fb7a4de1113da7ebfd3b5", "workflowRunId": "47613626054"}
```

</details>
