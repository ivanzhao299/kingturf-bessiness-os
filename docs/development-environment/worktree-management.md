# Git 工作树分类

`pnpm maintenance:worktrees` 以 `git worktree list --porcelain -z` 为清单，区分主工作树、`tmp` 直接子树、`tmp` 多层子树、项目内其他和外部登记树。分配和回收从绑定的项目内工作树执行。历史工作树处置需另行授权。

完整视图报告 HEAD、分支、detached、加锁和 prunable 状态。Git 状态统计修改、未跟踪和 ignored 匹配项。ignored 目录可能同时含构建缓存和业务文件，留待核实。默认比较本机已有的 `refs/remotes/origin/main`。用 `--ref refs/heads/main` 比较本地主线。独有提交大于零表示 HEAD 有不在比较基准祖先链内的提交。独有提交为零时仍需核对持有、证据及现场改动。

进程足迹和任务登记提供归属线索。其他 Codex 会话使用情况可能无法看见，无使用足迹时维持「未确认」。扫描按最近的登记根归属，父工作树和嵌套工作树分别统计。外部树仅查询 Git 状态及归属。原始清单在本机临时文件，聚合数据见[基线报告](baseline-audit.md)。
