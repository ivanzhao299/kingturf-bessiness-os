# b10fe183 生产只读验收与发布回执

2026 年 12 月 9 日，新加坡时间（UTC+08:00）。正式发布运行 `48208278664` 成功，回执作业于 10:23 完成。归档时公网健康和就绪正常，`/version` 仍为 `b10fe183b99260690b5d0a79fefb76e1578da8c7`，部署标识为 `application-48208278664-1`。48 个应用文件与获批 Web 镜像逐字节一致，附加验证的首页路径 `/` 同样匹配。[正式发布](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48208278664) · [公网版本](https://erp.kingturf.cn/version)

## 三项独立只读验收

三名独立复核人各负责一项。生产核验使用公网 GET 和生产 PostgreSQL `BEGIN READ ONLY` 短事务，数据库只返回聚合结果。首轮匿名会话探针返回 401，当时尚无已认证的生产浏览器会话。首轮确认了三项修复的上线文件，登录后的观察见后续[生产登录后只读复验](#生产登录后只读复验)。首轮没有提交发货申请、创建报价、分配或改派线索。

### 发货无合格批次

- **验收判据**为来源查询成功但没有可履约来源时，明确提示没有通过订单、质量、成本和付款门禁的来源，禁用「继续填写放行申请」，且申请表单不打开。读取失败时显示重试。有效来源选中后才可继续。独立从公网获取 `assets/shipment-console-D3sjibed.js`，其 SHA-256 为 `a33896e38bbd618399b14b7ba997c4cafe8b485ea550ade0bf5903937876884d`，与获批镜像清单一致。复核该包的空态、重试及继续按钮文案，并追踪表单打开守卫。[入口守卫](../../apps/web/src/commercial/console/shipment-console.tsx#L183) · [界面状态](../../apps/web/src/commercial/console/shipment-console.tsx#L383)
- **现场范围**内聚合到 2 个可追溯批次，其中 1 个已放行。已放行批次仍需满足业务来源与其他门禁，数据库质量状态无法单独确认某一账号的可履约列表。匿名读取生产来源接口返回 401，生产空态未直接观察。发布前的桌面、手机用例通过「失败后返回空来源并禁用继续」和「失败后恢复有效来源再打开表单」。[组件用例](../../apps/web/src/commercial/console/shipment-console.test.tsx#L51) · [隔离浏览器用例](../../tests/e2e/shipment-quote-lead-mvp.spec.ts#L34)

### 报价同金额成本记录

- **验收判据**为同金额记录按可见方案、版次和核算时间区分。若标签仍相同，追加完整成本 ID。预选、政策预评估与报价创建使用所选完整 ID，关联数据缺失时阻止提交。独立获取公网 `assets/mount-BUNG_VGc.js`（441,310 字节），SHA-256 为 `c74a37a8de1b377af323913318929f64e8a8df456575dabd8ac22929bfeaec5a`，与获批镜像清单一致。[标签与判重](../../apps/web/src/commercial/console/quote-forms.tsx#L8) · [当前选择校验与报价链路](../../apps/web/src/commercial/console/quote-console.tsx#L149)
- **现场样本**由 `cost_sheet_decisions` 按租户、币种、金额聚合。5 条记录中有 1 组同额的 2 条记录，两条均有方案编码和版次，关联同一方案修订，核算时间按界面时区显示到分钟后不同，完整 ID 也不同。按上线标签规则，该组可以用核算时间区分。尚未观察两个选项在同一生产账号中显示。发布前的桌面、手机浏览器用例和组件断言覆盖同额选择、完整 ID、标签冲突及失效预选。[隔离浏览器用例](../../tests/e2e/shipment-quote-lead-mvp.spec.ts#L176) · [组件用例](../../apps/web/src/commercial/console/quote-console.test.tsx#L229)

### 线索无可选负责人

- **验收判据**为可见的启用员工列表确实为空时显示空态说明，保留已知负责人系统 ID（UUID）的输入。目录故障可局部重试，保留负责人及分配原因草稿。独立复核的公网 `assets/mount-BUNG_VGc.js` 含空目录、UUID 输入和重试文案，文件字节与上项所述的获批镜像一致。生产聚合有 5 条未删除线索和 12 名未删除的启用员工；某一账号的可见范围取决于权限，生产空目录抽屉未直接观察。[表单与提示](../../apps/web/src/commercial/console/lead-console-drawer-forms.tsx#L220)
- **隔离验证和边界**。发布前桌面、手机验证了目录故障、原处重试和草稿保留。构造「可选项为空且仍有游标」的组件状态时，当前逻辑会同时显示空态和加载更多，与方案的末页判据有差异。按本版正常接口，浏览器每次请求最多 100 名启用员工，缺少启用状态字段权限时接口返回 403。服务端只对可见且启用的员工分页，有第 101 条才返回下一页游标，因此空选择与非空游标的组合在正常接口下不可达。本次生产样本也低于该页容量。发布前浏览器用例没有单独断言这个构造状态。[隔离浏览器用例](../../tests/e2e/shipment-quote-lead-mvp.spec.ts#L125) · [请求分页](../../apps/web/src/shared/crm-http.ts#L12) · [字段权限](../../apps/api/src/people-filter.ts#L31) · [游标生成](../../apps/api/src/pagination.ts#L33)

精确候选的本地全量 CI 已通过（API 18,685 项、Web 1,224 项）。候选形成前的隔离 Chromium 运行通过专项 8 项、既有 P1 11 项及目录分页探针，独立复核人查验了相关用例和运行状态。生产发布作业另外通过同次制品绑定的 14 项双视口业务检查和 10 项账号自助检查。[实施与隔离验收](../tasks/shipment-quote-lead-mvp-2026-12-08.md#生产候选与恢复材料) · [候选合并门禁](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48031974910)

## 生产登录后只读复验

2026 年 12 月 9 日 11:28（新加坡时间），由用户在独立 Chrome 窗口亲自登录，三个复核人分别使用同一会话中的独立标签。公网确认生产仍为 `b10fe183`，部署标识为 `application-48208278664-1`。验收标签仅放行同源读取请求，三项均未尝试发起业务写请求。所有样本均为生产现有记录，复核只记录脱敏的控件状态和计数。[公网版本](https://erp.kingturf.cn/version)

- **发货无合格批次 · 通过。** 打开「发起发货门禁检查」后，来源 GET 返回 200，可见的可履约来源为 0。页面显示「没有通过订单、质量、成本和付款门禁的可履约来源」。「继续填写放行申请」禁用，申请表单未打开。
- **报价同金额成本 · 通过。** 成本 GET 返回 200，新建报价表单显示 5 条成本选项，其中有 1 组同额的 2 条记录。两条的方案信息相同，显示的核算时间不同，标签和选项值均不同。先后选择两条，表单分别保留了所选项。验收止于选择，未提交报价。
- **线索无可选负责人 · 空态缺少样本。** 公海可见 4 条线索。打开其中一条的「分配线索」表单，员工目录 GET 返回 200，「负责人」下拉有 12 个非占位选项，没有「加载更多负责人」或错误提示。当前账号的可见目录有候选，无法在这组真实数据上验证空目录说明与手输 UUID 的联动。未录入、提交或改派。

### 线索无可选负责人 · 切换登录后补验

2026 年 12 月 9 日 11:59:59 和 12:06:37（新加坡时间），独立复核人分别在切换前和用户确认亲自切换登录后打开生产线索页。两次均在公海看到 4 条可见线索，并打开现有线索的「分配线索」表单。两次 `GET /api/v1/employees?status=active` 均返回 HTTP 200、12 条记录且无下一页游标，表单的「负责人」下拉均显示 12 个非占位候选。例行目录请求和带 `status=active` 的验收请求按查询参数区分。

**结论为仍缺真实空态样本。** 两次表单均未出现「当前可见范围内没有可选的启用负责人」或手输 UUID 字段，现场未观测到目录成功返回零条且无下一页的情形。复核仅记录两次会话所见，未采集账号标识。验收页没有非只读请求，未调整权限、创建数据、填写或提交表单。

### 线索负责人目录空态的隔离合成验收

2026 年 12 月 9 日，独立复核人在 Chromium `158.0.8127.108` 的两个全新浏览器上下文中复用生产候选 `b10fe183` 的 Web 制品，实际视口宽度分别为 1440 px 和 390 px。另一位复核人重新计算了制品全部 48 个应用文件的字节长度和 SHA-256，逐项与获批镜像清单一致。[48 个应用文件清单](artifacts/b10fe183-48208278664/web-static-manifest.json.txt)

以合成账号打开一条可分配的公海线索。两档视口均在打开「分配线索」表单后实际收到合成的 `GET /api/v1/employees?status=active&limit=100` 响应，HTTP 200，响应体为 `{"items":[],"nextCursor":null}`。两档均显示完整提示「当前可见范围内没有可选的启用负责人。可输入已知员工系统 ID，或联系管理员。」并显示「负责人系统 ID（UUID）」输入框。实测可键入并保留合成 UUID。负责人下拉、目录重试和加载更多按钮均未出现。

**隔离合成空态通过，生产仍缺真实空态样本。** 测试上下文的请求均由工具拦截，静态内容来自本地制品，API 使用合成响应。外联和写请求均为零，没有提交表单，也没有修改生产数据或权限。

### 线索负责人目录空态的自动化回归

PR #123 将隔离验收的核心判据纳入 Web Vitest 常规门禁，2026 年 12 月 9 日 14:59（新加坡时间）合入 `main`（`92f5993f`）。用例通过实际 Fetch CRM 端口、控制器和线索控制台挂载打开合成公海线索的分配表单。接口替身只接受 `GET /api/v1/employees?status=active&limit=100`，返回 HTTP 200、`{"items":[],"nextCursor":null}`。用例对比 UUID 字段旁的完整空态提示，确认字段可编辑并保留合成输入、没有负责人下拉或加载更多，且唯一请求为目录 GET。[PR #123](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/123) · [回归用例](https://github.com/ivanzhao299/kingturf-bessiness-os/blob/92f5993fa38f8caf621452bfdb717149d342d375/apps/web/src/commercial/console/console-choices.test.ts#L421)

故障注入在独立临时源码副本中进行，每次只运行该用例。未改动副本时通过（退出码 0）。截去空态提示中关于员工系统 ID 和联系管理员的第二句后，完整文案断言失败（退出码 1）。单独给 UUID 输入框加上 `readonly` 后，可编辑性断言失败（退出码 1）。两处分别恢复后复跑通过（退出码 0）。故障代码未进入 PR。

本地 Web 测试通过 1,225 项。PR #123 的远端 CI `48244217311` 通过全量 `pnpm ci:local`、M0、T6 和合并树汇总。质量任务日志明确记录新增用例执行通过，同文件 13 项及 Web 1,225 项均通过，CodeQL `48244217066` 也通过。[CI 运行](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48244217311) · [质量任务原始日志](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48244217311/job/148098576073) · [合并树汇总](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48244217311/job/148110865437) · [CodeQL](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48244217066)

**生产仍缺真实空态样本。** 自动化回归使用合成目录和线索，补充的是空态显示与输入交互的证据。

## 发布与恢复

| 项目         | 值                                                                        |
| ------------ | ------------------------------------------------------------------------- |
| 生产候选     | `b10fe183b99260690b5d0a79fefb76e1578da8c7`                                |
| 发布控制     | `1313d0d8683c55f87a97cef17fb89c128d855da8`                                |
| 生产前序     | `beed0be25916ffd2a4f5e10d5a3f61affed14404`                                |
| 兼容恢复     | `381f68cd22ca23fb4c41998d2da540ec9888905e`                                |
| API OCI 摘要 | `sha256:46de56d88d60964e415ee12cb62b91dfbae3c7e3a5e3db0ba06dcde2db7a3a91` |
| Web OCI 摘要 | `sha256:63e364535429c7a48c4fff12bb42b935071165c7e75deefaf36d5806c76abccd` |
| 数据库       | 106 条迁移登记全部匹配，部署跳过迁移                                      |

上次运行在磁盘空间预检停止。当前运行使用续期后的发布窗口，触发前复查生产 `/data` 可用 17,808,822,272 字节（16.59 GiB），超过 5 GiB 门槛。正式部署和回执作业通过。[首次发布运行](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48043068173) · [授权续期](https://github.com/ivanzhao299/kingturf-bessiness-os/pull/118) · [部署原件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48208278664/artifacts/16241901258)

## Web 对账与原件

正式工作流和主协调分别通过 HTTPS 获取应用文件，要求 HTTP 200、原始字节长度和 SHA-256 与同一获批镜像清单一致。独立归档复跑再次匹配 **48/48 个文件**。`index.html` 计入文件数，`/` 是同一文件的附加路径，共 **49/49 个公网路径**。归档复跑结果的原始字节与正式公网证明相同，且两者都与机器回执记录的摘要一致。[候选文件清单工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48208278664/artifacts/16241620972) · [正式回执工件](https://github.com/ivanzhao299/kingturf-bessiness-os/actions/runs/48208278664/artifacts/16241636605)

以下 JSON 原件按发布工件字节保存，包含末尾换行。`.txt` 后缀保留工具生成的原始格式，避免仓库格式化改变摘要。

| 原件                                                                                       | SHA-256                                                            |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| [机器回执](artifacts/b10fe183-48208278664/release-receipt.json.txt)                        | `7b7f030872a5e31ee9951c61b5c0ea3391b9cc0b8358ee301a125f82cf60659e` |
| [48 个文件的路径、长度及摘要](artifacts/b10fe183-48208278664/web-static-manifest.json.txt) | `32da4d3d6edd419eb5b204456cf600b2f8ea75efa82bcd49649bf7066e151792` |
| [49 条公网路径核验结果](artifacts/b10fe183-48208278664/public-web-static.json.txt)         | `146dcd57da1bd2578c0821023e500e04f5b2ee16753063899e34d61a0b21e5e9` |
