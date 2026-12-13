# 工作台账号登录

状态：本机开发，未提交、未发布。设计依据见 [ADR-0003](../adr/0003-opaque-session-authentication.md)。

| 用途     | 地址                                                     |
| -------- | -------------------------------------------------------- |
| 发起登录 | `https://erp.kingturf.cn/api/v1/auth/workbench/start`    |
| 回调     | `https://erp.kingturf.cn/api/v1/auth/workbench/callback` |

- 默认关闭。服务端同时配置 `WORKBENCH_OIDC_CLIENT_ID`、`WORKBENCH_OIDC_CLIENT_SECRET` 后启用；只配一个则拒绝启动。
- 迁移：`0107_workbench_identity_links.sql`，只新增一张表。
- 关闭或回退：清空两项配置并重启；绑定数据保留，账号密码登录不受影响。

发布前待核：服务器能否访问 `id.cnjinhu.com`；`compose.production.yaml` 的改动如何到达服务器；真实身份服务联调。
