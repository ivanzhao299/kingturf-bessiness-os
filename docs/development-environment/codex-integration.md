# Codex Stop 提示

[项目 Hook 配置](../../.codex/hooks.json)使用官方项目级 `.codex/hooks.json` 的 `Stop` 命令事件，超时三秒。只读 Git 和本机任务登记，只提示本会话、本工作树中由人工标记完成且仍有待处理资源的任务。普通问答、未登记会话和其他工作树静默。

Hook 只返回可选 `systemMessage`。重触发时按登记状态给出同样的提示，`stop_hook_active` 为真时直接静默。不会发起续轮、自动验收、扫描项目、停止服务或清理资源。

Codex 项目 Hook 的信任由用户审阅。CLI 可用 `/hooks` 查看并决定是否信任。此次交付项目配置和隔离输入测试。官方行为见 [OpenAI Hooks 说明](https://developers.openai.com/codex/hooks/)。
