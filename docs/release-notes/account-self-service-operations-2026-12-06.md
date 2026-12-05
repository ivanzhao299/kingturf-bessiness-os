# 账号自助与密码规则更新日志（运维版）

本页按生产发布记录列出账号自助、密码规则及验收结果。所有时间均为新加坡时间（UTC+08:00）。 [用户版更新日志](account-self-service-user-2026-12-06.md) · [系统使用手册](../runbooks/kingturf-user-guide.md)

## 生产发布顺序

| 生产日期            | 业务版本   | 交付与迁移                                                                                                                     | 发布记录                                                                                                                                                                           |
| ------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-05          | `2eac9cda` | M1 主动改密、M2 个人资料。追加 `0104_credential_change_attempts.sql` 和 `0105_employee_preferred_name.sql`，迁移登记 103→105。 | [发布运行 47518410371](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47518410371)                                                                              |
| 2026-12-06 04:10:15 | `811ae52c` | 统一管理员表单与服务端的 Unicode 长度校验及提示。批准后缀为空，迁移登记仍为 105。                                              | [发布运行 47560886409](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47560886409) · [零迁移回执](../evidence/password-policy-production-release-2026-12-06.md) |

## 变更与兼容性

- **M1 主动改密**。复用 `PUT /api/v1/auth/credential`，保留当前密码校验、同源及 CSRF 校验、凭据并发检查。成功后写入审计并撤销全部旧会话，用户需重新登录。0104 为改密尝试引入独立限速，触发时返回 HTTP 429 和 `Retry-After`。 [实施记录](../tasks/account-self-service-mvp-2026-12-05.md#m1-主动改密) · [PR #90](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/90)
- **M2 个人资料**。新增 `GET/PATCH /api/v1/me/profile`，作用于当前登录者。0105 增加可空的个人称呼字段，首版只接受个人称呼写入。修改及审计在同一事务提交，审计保留变更字段名。 [实施记录](../tasks/account-self-service-mvp-2026-12-05.md#m2-个人资料) · [PR #91](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/91)
- **设密校验**。生产继续使用至少 15 个 Unicode 码点的下限，覆盖开通、重置、首登和主动改密。管理员表单按码点校验，并保留原始输入的首尾空格。服务端继续离线筛查常见、已知泄露及可从账号或组织推测的密码。既有凭据仍按原散列登录。 [密码策略实现](../../apps/api/src/password-policy.ts) · [PR #94](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/94)
- **合并与发布口径**。PR #92 的 8 字符下限曾合入主分支。12 月 5 日正式发布的 `2eac9cda` 保留 15 码点下限，后续正式发布的 `811ae52c` 将 15 码点规则统一至各设密表单。租户参数 `security.password.minLength` 为预留项，运行时下限由应用常量确定。 [PR #92](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/92) · [PR #94](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/94) · [租户参数说明](../adr/0013-tenant-settings.md)

## 811ae52c 正式发布核验

- 固定控制提交 `9ad7dbdd` 的 `quality` 和 `Required merged-tree quality and journey summary` 均通过。候选通过桌面和移动浏览器 T1–T7 共 14 场景、294 步，J04 共 2 场景、64 步。隔离 PostgreSQL 演练验证兼容恢复镜像 `bf2c2f29`、运行时恢复和恢复后的授权写入。 [控制 CI](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47558749163) · [兼容恢复报告](../../release-materials/compatible-recovery/811ae52c88c9371b3f36b1af2c6348f812a67e99/report.json)
- 持有生产锁后，核对实际前序 `2eac9cda`、105 条完全匹配的登记及空迁移计划。完成备份恢复及应用写闸校验后切换应用，切换后解除写闸。105 条登记的名称、校验和及原登记时间均一致。 [生产部署作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/47560886409/job/145810254990)
- 上线后确认 API 与 Web 实际 OCI 摘要匹配获批制品。公网健康、就绪和版本均返回 HTTP 200，版本为 `811ae52c`。48 个公开 Web 路径与获批镜像逐字节一致。04:11:15 生成正式机器回执，原件及摘要见仓库归档。 [零迁移发布回执](../evidence/password-policy-production-release-2026-12-06.md)
