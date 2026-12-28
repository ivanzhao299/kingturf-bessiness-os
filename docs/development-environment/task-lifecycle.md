# 任务登记和收尾

从任务工作树执行。默认会话取 `CODEX_THREAD_ID`，普通终端可填写 `--session`。任务 ID 跨工作树唯一。会话标识用于协作归属。

```sh
pnpm maintenance:task --session dev-a create sample-task
pnpm maintenance:task --session dev-a allocate sample-task vite
pnpm maintenance:task --session dev-a state sample-task testing
pnpm maintenance:task --session dev-a run sample-task RESOURCE_ID -- node path/to/foreground-producer.mjs
pnpm maintenance:task --session dev-a state sample-task pending_acceptance
pnpm maintenance:task --session dev-a archive sample-task .local-acceptance/approved-trace.zip
pnpm maintenance:task --session dev-a state sample-task completed --accepted
pnpm maintenance:task list
```

将分配输出的 ID 填入 `RESOURCE_ID`。生成器从 `KINGTURF_MAINTENANCE_RESOURCE` 取绝对目标路径。Vite 使用配置的 `cacheDir`，构建和测试使用相应输出选项。前台命令须等子进程退出并关闭输出后再返回成功。工具保存成功时的文件树指纹，用于复核回收资格。

`register TASK KIND PATH` 登记工作树内的保留资源，支持 `log`、`fixture`、`report`、`other`。`register-object TASK KIND LOCATOR` 记录工作树、服务、容器、数据库或端口标识，由相应负责人处理。验收文件独立留存，再可用 `archive` 针对仓库相对路径封存。归档位于主工作树的 `tmp/.kingturf-maintenance/evidence/`，登记包括源路径、大小和 SHA-256。只传入经过人工核对的证据。单文件上限 64 MiB。

任务登记含创建与更新时间、工作树身份、分配收据、证据和回收记录。共享写入用目录锁、原子替换及 fsync。任务 ID 重用、错误会话、工作树变动和活跃资源状态切换会被拒绝。

| 状态                 | 处理方式                     |
| -------------------- | ---------------------------- |
| `active`             | 开发中，可分配独占资源       |
| `testing`            | 测试或复验，保留资源         |
| `pending_acceptance` | 等待明确验收，保留复现现场   |
| `completed`          | 人工确认后可预览合格资源     |
| `failed`             | 保留失败现场                 |
| `interrupted`        | 保留中断时状态               |
| `retained`           | 继续保留，可重新进入测试     |
| `reclaimed`          | 已完成任务的分配资源均已回收 |

最终答复说明分支、资源、验收位置、门禁结果和回收核账。
