# 账号自助密码规则零迁移发布回执

生产版本 `811ae52c88c9371b3f36b1af2c6348f812a67e99` 于 **2026 年 12 月 6 日 04:10:15** 完成应用切换。正式回执于同日 04:11:15 生成。本页时间均为新加坡时间（UTC+08:00）。 [正式发布运行](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47560886409)

## 授权与发布控制

项目负责人批准发布 `811ae52c`，迁移后缀为 `[]`。授权于 02:45:06 记录，执行窗口至 08:45:06。固定控制提交 `9ad7dbdd2325e2894d2b7bad763b540ad41cb335` 的 `quality` 和 `Required merged-tree quality and journey summary` 分别于 03:38:46 和 03:38:54 通过。正式 `release.yml` 于 03:39:54 启动。 [固定控制及授权](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/95) · [固定控制 CI](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47558749163)

| 发布身份 | 完整提交                                   |
| -------- | ------------------------------------------ |
| 业务版本 | `811ae52c88c9371b3f36b1af2c6348f812a67e99` |
| 生产前序 | `2eac9cda0922af96299dbc4fa0796c4f64770d23` |
| 固定控制 | `9ad7dbdd2325e2894d2b7bad763b540ad41cb335` |
| 兼容恢复 | `bf2c2f29e4d9d776f1e4c0ff65d393363d3d967f` |

## 生产执行与验收

- 04:08:38 完成锁内前置核对。生产部署标记和实际版本均为 `2eac9cda`，105 条迁移登记逐项匹配，计划为 `FULLY_MATCHED`，待执行项为空。发布跳过迁移。上线后复核 105 条登记，名称、校验和及原登记时间均一致。 [生产部署作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47560886409/job/145810254990)
- 候选镜像通过桌面和移动视口 T1–T7 共 14 个场景、294 步，J04 共 2 个场景、64 步。兼容恢复与运行时恢复通过。生产应用切换通过备份恢复和写闸校验，切换后写闸已停用。
- 04:12:17 的独立生产复核确认实际 API 与 Web 容器健康，镜像摘要与获批制品一致。公网健康、就绪和版本均返回 HTTP 200，依次确认 `ok`、`ready` 及 `811ae52c`。47 个应用文件及根路径共 48 个公开路径与候选 Web 镜像逐字节匹配。 [生产版本端点](https://erp.kingturf.cn/version)

| 生产镜像 | OCI SHA-256                                                               |
| -------- | ------------------------------------------------------------------------- |
| API      | `sha256:bf317c6e21fbed37965863740358be9085a47a962be0ec80ed1511cb7dac2ad5` |
| Web      | `sha256:c4dfcee7cefea8ac0b159aa980e767cf8f66c94a450a5a32921466f0705fb790` |

## 正式机器回执

回执工件 ID 为 `15950738723`。工件 ZIP 的 SHA-256 为 `6f91f09d5b7df059913eb4431e00072d99dba18148b459841b4abfde52b4fa80`。工件内 `release-receipt.json` 的 SHA-256 为 `6cd6a7103a41fe1c9f4fc393977a445a8b4b25507511b35d543dd5c44a9f7477`。以下保存 JSON 原始字节，包含末尾换行。 [正式回执作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47560886409/job/145811148321) · [GitHub Actions 原始工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47560886409/artifacts/15950738723)

<details>
<summary>release-receipt.json 原文</summary>

```text
{"candidate": {"apiDigest": "sha256:bf317c6e21fbed37965863740358be9085a47a962be0ec80ed1511cb7dac2ad5", "commitSha": "811ae52c88c9371b3f36b1af2c6348f812a67e99", "manifestSha256": "15b21b5fc017e18d066f059287435f711bedf521ba7aa3c7adf5d51cddda3077", "runId": "47560886409", "webDigest": "sha256:c4dfcee7cefea8ac0b159aa980e767cf8f66c94a450a5a32921466f0705fb790"}, "candidateRehearsalSha256": "0e008b25f80d70821f660be0163a23c3a3de531d3ec1018cb430d04e8f3aa268", "compatibleRecoverySha": "bf2c2f29e4d9d776f1e4c0ff65d393363d3d967f", "controlSha": "9ad7dbdd2325e2894d2b7bad763b540ad41cb335", "deploymentEvidenceArtifact": "application-recovery-evidence", "j04EvidenceSha256": "4434affacad7fba3d73a5fc99687f7ece70a96107a9bd6e90e500b6ce29235d0", "m4JourneyViewports": 14, "m4ReportSha256": "c815f732e602573da3d080e8d6a2bb93edb5364acf4073f9ae630bb1a9a8559b", "migrationPrefix": {"candidateLastMigration": "0105_employee_preferred_name.sql", "candidateMigrationCount": 105, "sourceSha": "2eac9cda0922af96299dbc4fa0796c4f64770d23", "startMigrationCount": 105}, "migrationSummary": "skipped (registry already FULLY_MATCHED at 105 migrations)", "publicWebMatchedPaths": 48, "publicWebStaticSha256": "3bad52e04250cb3066dbda7f172391c8c850c9d3d763d7b247781d42ca67721b", "runtimeRehearsal": {"databaseDownAlertedAndRecovered": true, "productionAccessed": false, "queueAndLatencyAlertedAndRecovered": true}, "schemaVersion": 1, "webStaticManifestSha256": "414087d01f115f025e05a3fb903e6d2b548c43c22d3c0f3f24b6a98e2f3c09a7", "workflowRunId": "47560886409"}
```

</details>
