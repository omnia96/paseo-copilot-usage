Copilot Usage 会在 Paseo 的「使用量」视图中显示 GitHub Copilot 的额度余额与使用进度条，包括 AI 额度、代码补全、高级请求及重置日期。

插件在守护进程所在设备上直接调用本地 GitHub Copilot CLI（`copilot --headless --stdio --no-auto-update`）的 `auth.getStatus` 和 `account.getQuota` JSON-RPC 接口，与 Copilot CLI 中 `/usage` 的数据源一致。请先安装 GitHub Copilot CLI 并通过 `copilot login` 登录拥有 Copilot 权限的账号，无需依赖 GitHub CLI（`gh`）。

插件不会读取、保存或记录认证令牌，认证与额度请求均由 Copilot CLI 在守护进程所在设备上直接完成。
