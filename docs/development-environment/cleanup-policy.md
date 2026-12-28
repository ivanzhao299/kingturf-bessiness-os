# 任务资源回收策略

工具处理登记时新建的独占目录，支持 Vite、任务私有依赖、Web／API 构建、覆盖率、Playwright 临时输出和 TypeScript 编译缓存。目录位于工作树下 `.kingturf-maintenance-owned/` 的随机任务和资源槽位内。普通构建路径、历史工作树、主项目依赖、共享 pnpm 存储、证据、发布或回滚包、数据库及卷、源码、Git 忽略的业务文件和配置受保护。

先停妥本任务的前台生产者、验收并另存证据。

```sh
pnpm maintenance:cleanup --session dev-a sample-task RESOURCE_ID
pnpm maintenance:cleanup --session dev-a sample-task RESOURCE_ID --apply --approve PLAN --expires TIMESTAMP
```

逐项检查预览中的路径、大小和任务来源。只有获明确授权才执行第二条，把 `PLAN` 与 `TIMESTAMP` 替换为同一份预览的 `plan` 和 `expires`。计划最长 15 分钟。预览不写文件。执行时重新核对任务、生产者指纹、Git 跟踪／忽略状态、进程路径、槽位身份和挂载，再移入同槽位隔离区复核后逐项清理。成功后相同命令返回已回收记录，核账用路径内的 `st_blocks`。宿主机可用空间、WSL 虚拟盘体积与文件系统延迟释放另计。

同工作树中的另一活跃登记任务、已观察到的资源使用、任务生产者会话残留、链接、跨挂载、工作树重叠和文件替换会阻断回收。普通 pnpm 带符号链接或共享 inode 的布局保留。可回收的任务私有依赖须独立安装，文件为私有且无链接。

WSL 用户和 Codex 会话须遵循独占目录与前台生产者约定。生产者租约、成功时的文件树指纹、独立生产者进程会话和范围内的进程足迹互相补充。预览列出同 UID 不可检查的视图数量，供操作者核对实际使用范围。生产、预览和执行须处于同一可见的 PID 命名空间。独立 Codex 沙箱调用可能使用不同的命名空间，遇到此情况应留存现场，后续从持久的 WSL 终端执行新任务。容器、其他挂载命名空间、分离后继续运行的子进程及未登记协作写入存在可见性限制。任务登记过容器、数据库、服务或端口时，工具会挡住该任务的自动回收，交由现场复核。资源曾交给其他生产者或归属不能确认时，保留现场。同 UID 能改写自己的文件，登记和计划摘要用于协作和复核。

回收中断进入 `quarantined`，按[故障排查](troubleshooting.md)复核。现有 [.local-acceptance 手动清理](../local-acceptance-cleanup.md)继续单独人工执行。正式发布维护脚本由[发布 runbook](../RELIABILITY.md)管理。脚本现行版本核验恢复点和活跃镜像，并保留恢复材料。
