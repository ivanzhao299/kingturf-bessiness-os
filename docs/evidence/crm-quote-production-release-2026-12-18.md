# CRM 与报价生产发布回执

北京时间 2026 年 12 月 18 日 19:15:39，生产应用在获批的 18:00–21:00 维护窗口内完成切换，发布运行 `50277414595` 全部通过。执行范围为 `0107`、`0108` 和应用切换。上线独立复核确认 108 条迁移登记完全匹配，场地报价试点开放租户数为 0。 [正式发布](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/50277414595) · [审批 PR](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/155)

| 发布身份     | 完整提交                                   |
| ------------ | ------------------------------------------ |
| 生产前序     | `8274019c94e4b36eec62ef3ab99d7dd7afd7e193` |
| 上线候选     | `8301e487429ac9a17a1fedaaf9564b8e2fa1f1fc` |
| 固定发布控制 | `1099cd4490ab604d7637448fd4966b35af3de6b5` |
| 兼容恢复版   | `9949755a53b5467c82b2b2fcb6696ef83c774b3c` |

## 上线和迁移核验

- 19:13:33，生产锁内核对前序版本和 106 条登记。写闸探针返回 503，后台进行中任务及前序未交付任务均为 0。生产备份的隔离恢复校验通过，恢复库登记数为 106。19:13:53，迁移执行完成，生产登记达到 `FULLY_MATCHED` 和 108 条。 [生产部署作业](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/50277414595/job/155094589345) · [迁移日志工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/50277414595/artifacts/17220971609) · [迁移核验摘录](artifacts/8301e487-50277414595/migration-verification.json)
- 18:03:48 和 19:16:53 两次独立查询使用只读事务。前 106 条的名称和校验和逐条一致，新增两条的校验和与候选 SQL 字节匹配。上线后 108 条的校验和差异为 0。登记快照记录迁移名称、校验和、查询时间和试点开放租户数。 [上线前快照](artifacts/8301e487-50277414595/registry-before.json.txt) · [上线后快照](artifacts/8301e487-50277414595/registry-after.json.txt)
- 上线后公网 `/version` 返回候选完整 SHA 和部署标识 `application-50277414595-1`，`/health` 为 `ok`，`/ready` 为 `ready`。公网 48 个路径与获批 Web 镜像逐字节一致，发布回执绑定桌面、移动共 14 项业务旅程与 10 项账号自助验收。 [公网响应留档](artifacts/8301e487-50277414595/public-endpoints.json.txt) · [独立核验回执](artifacts/8301e487-50277414595/verified-receipt.json.txt) · [应用切换证据](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/50277414595/artifacts/17219614661)

| 实际执行迁移               | SQL SHA-256                                                        |
| -------------------------- | ------------------------------------------------------------------ |
| `0107_lead_activities.sql` | `3a5898d5ec4ad71d639fb10135a8150b3b4ebcd99aaf98169792d935720b3aec` |
| `0108_crm_follow_ups.sql`  | `44545a7fb93fccbf63c2e008bd95a1fca7e77c83b55af0bea3620ab1ac319cd6` |

## 兼容恢复演练

- 17:39:57 完成正式隔离演练。演练库从前序 106 条进入候选的 108 条，在候选切换失败后由获批兼容恢复版接管。恢复版带写闸启动，版本、健康及就绪探针通过，解除演练写闸后，合成租户设置发布和幂等重放返回 200。六项演练检查全部通过，恢复前后 108 条迁移登记（含登记时间）和迁移状态文件一致。原报告 SHA-256 为 `8832e4634c34a9118528b9258770094bd23ae1f270d915501bfdd428bb2c0698`。 [正式恢复报告原件](../../release-materials/compatible-recovery/8301e487429ac9a17a1fedaaf9564b8e2fa1f1fc/report.json) · [兼容恢复制品索引](../../release-materials/compatible-recovery/8301e487429ac9a17a1fedaaf9564b8e2fa1f1fc/transport-source.json)
- 发布流水线另以同一候选镜像验证 106 → 108 迁移、数据库中断告警与恢复，以及积压和延迟告警与恢复。该次隔离演练已绑定候选、恢复版、固定发布控制和正式发布运行号。 [同次演练绑定](artifacts/8301e487-50277414595/release-rehearsal-binding.json.txt) · [同次演练工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/50277414595/artifacts/17220553778)

正式机器回执按原始字节保存，SHA-256 为 `0346c36391d8bff05de69f0b70c081edabbfdf3619ba359acbed845d0dda7085`。证据目录内可运行 `sha256sum -c SHA256SUMS` 复核归档文件和发布材料目录中的恢复报告。 [正式回执原件](artifacts/8301e487-50277414595/release-receipt.json.txt) · [回执工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/50277414595/artifacts/17220669509) · [摘要清单](artifacts/8301e487-50277414595/SHA256SUMS)

## 场地报价试点

**保持关闭，分岗名单确认后再开。** 上线时开放租户为 0。试点启用沿用经发布的租户员工名单与既有岗位权限，范围止于签发。合成分岗验收已覆盖混合单位和单一平方米场地单，签发后信用、合同、订单与系统外发均拦截。标准报价完成信用、合同、转单及外发入队验证。生产上线复核使用公网读取和数据库只读事务。 [实施及验收 PR](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/154)
