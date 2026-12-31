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

## Docker 资源登记

创建可控临时容器或新构建镜像时，使用非秘密标签记录项目、任务、代际、所有者和用途。记录实际创建与末用时间、完整容器 ID 或镜像内容 ID、容器与镜像的引用、依赖及重建依据、证据状态。共享或已拉取的镜像只登记引用，不修改其标签。保留项记录原因、带时区的截止时间和确认接续的所有者。

容器使用 `pnpm maintenance:task --session dev-a register-object sample-task container FULL_CONTAINER_ID` 登记。`register-object` 支持 `worktree`、`port`、`container`、`service`、`database`。镜像信息及标签、依赖、生命周期和保留信息补充到本机受控的私有证据账簿，关联任务及容器登记；镜像没有独立的登记 kind。账簿只保存脱敏元数据，经过核对的仓库相对路径证据按现有 `archive` 规程封存。

正常结束、失败和中断时均对账。用 `maintenance:closeout` 汇总登记及收尾现场，独立复核实际资源、依赖与接续回执。任务完成前确认瞬态容器已安全关闭，或由明确所有者接手续留并记录截止时间。工具的只读清单不能代替 Docker 现场复核及处置授权。处置边界见[回收策略](cleanup-policy.md#docker-资源处置)。

## 多会话工作包

正式工作包按[多会话工作流](sdlc-multi-session-workflow.md)记录父任务、叶包、generation 和稳定需求号，用[工作包模板](sdlc-work-package-templates.md)映射实际 maintenance 任务 ID。父工作包可对应多个独立资源任务，每个资源任务仍绑定创建者 session 和工作树身份。新会话先只读核对可信交接指针、候选和授权；归属未明时暂停写入。无合法接管入口时由原拥有者继续，或获授权建立新子任务并引用原记录。

分别记录资源状态、交付验收和授权状态。`completed --accepted` 记录操作者声明，业务批准与资源回收仍须核实真实决定。按版本化回执保存原件、失败和接收确认。证据位置与摘要按现有归档规程核对。合并后的只读核验见下节，执行者须使用对应任务拥有者身份。

## 合并后核验

证据归档后，从仍要保留的工作树按原会话标识运行。先核对本地比较引用等于实际集成 SHA。普通终端可沿用任务登记时的 `--session`。

```sh
pnpm maintenance:closeout sample-task --session dev-a
pnpm --silent maintenance:closeout sample-task --session dev-a --ref refs/heads/main --format json
```

清单显示验收状态、工作树的 Git 状态和保留项、登记的证据及其他资源。任务缓存逐项沿用现有回收预演，能预演时显示实际分配字节，有阻断时显示原因。若需要执行，显式运行 `maintenance:cleanup` 取得有效期内的独立计划，再按授权办理。清单中的证据是登记记录，结项时仍要核对归档完整性及人工持有。记录所有未处置项的路径、占用（未知时说明）、保留原因和重审条件。

以下模板可用于三种 Codex 会话交接。

- **启动**：按主线 `AGENTS.md` 核对仓库、分支和现有改动，优先复用环境。登记本任务 ID、会话、工作树、测试资源和独占缓存。验收证据单独留存。任务要求如下。
- **验收**：核对已验收版本及实际合并状态，归档证据，从保留的工作树生成任务收尾清单。逐项核对使用方释放和授权，按规程处理符合条件的资源，记录保留原因、大小、复核条件和门禁结果。
- **中断**：保留工作树和复现现场，记录 HEAD、未提交改动、资源、证据与下一步；将任务标为 `interrupted`。新会话先确认任务归属及原会话是否释放，再继续验证。
