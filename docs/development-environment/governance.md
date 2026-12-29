# 金特夫开发环境治理

在 WSL/Linux 中，从已登记的金特夫 Git 工作树运行。使用项目锁定的 Node 24、pnpm 10.33.4 和系统 Python 3。工具依赖 Python 标准库与 Git。运行数据保存在本机，同一 Git 公共目录下的各工作树共享任务登记。

| 命令                                       | 用途                             |
| ------------------------------------------ | -------------------------------- |
| `pnpm maintenance:report`                  | 快扫和阈值预警                   |
| `pnpm maintenance:audit`                   | 深扫、Git 状态和本机 Docker 汇总 |
| `pnpm maintenance:worktrees --format json` | 工作树清单、合并基准及归属线索   |
| `pnpm maintenance:task list`               | 查看共享任务登记                 |
| `pnpm maintenance:cleanup --help`          | 预览及复核已登记资源             |
| `pnpm maintenance:closeout TASK_ID`        | 合并后复查任务工作树、证据及资源 |
| `pnpm maintenance:test`                    | 临时仓库回归，接入 test 和覆盖率 |

自动化采集用 `pnpm --silent maintenance:audit --format json`。默认 Markdown 适合终端阅读。将原始清单、运行记录和机器路径保存在本机忽略位置。仓库提交只收聚合结果和复核说明。

阈值采用专项给定数值。项目 60／90 GiB，tmp 20／35 GiB，工作树 1／3 GiB，数量超过 30／60，Windows C 可用空间低于 50／20 GiB。可按次覆盖，例如 `pnpm maintenance:report --threshold tmp_gib=25,40`。未完成深扫只报告已遍历部分。各阈值只产生提示。

## 与金凤凰的对应关系

参考固定集成提交 `1fcab4f4857c5b93fedc16612e0c9f338e77ca71` 和主线合并提交 `c63087615d24b5a0076fbd18fd588783b9f7c820` 的维护文件。独立比较确认授权路径在两提交中一致。

| 参考模块             | 金特夫实现                                            |
| -------------------- | ----------------------------------------------------- |
| common／registry     | 复用 Git 公共目录定位、目录 FD、挂载 ID、锁和原子写   |
| scan／audit          | 单遍 inode 去重，适配 pnpm、Vite、Web／API 双构建分类 |
| registry／reclaim    | 前台生产者租约与完成指纹、计划有效期及二次检查        |
| stop／hooks          | 官方事件协议、会话绑定与三秒超时                      |
| policy／package 脚本 | 适配 Python CLI、金特夫阈值和独立运行目录             |

金特夫保留 Vite SPA、Node HTTP API、PostgreSQL 17、Docker Compose、Playwright 及原发布和验收机制。工具识别深层工作树，外部树只读分类。回收按任务目录和资源租约约束，其他 Codex 会话可以继续工作。

沿用金凤凰 PR #766 的合并后收尾流程。金特夫用 `maintenance:closeout` 汇总现有任务登记、Git 检查和缓存预演，并在工作树盘点中标出 `tmp/` 下包括已缺失登记在内的目录边界。

## 操作入口

- 先查[基线](baseline-audit.md)和[工作树判据](worktree-management.md)，确认可复用环境。
- 按[生命周期](task-lifecycle.md)登记，用分配的独占目录运行前台生成命令。
- 根据[回收策略](cleanup-policy.md)审阅预览、授权及核账，按[Codex Hook 配置](codex-integration.md)选择收尾提示。
- 用[故障排查](troubleshooting.md)处理异常，并查看[验证回执](verification-report.md)。
