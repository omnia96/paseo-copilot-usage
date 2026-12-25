Copilot Usage 会在 Paseo 的「使用量」视图中显示 GitHub Copilot 额度，包括聊天额度、代码补全、高级请求及接口返回的重置日期。

插件使用当前 GitHub CLI 账号访问 github.com。请先运行 `gh auth login`，并确认该账号拥有 Copilot 使用权限。插件通过 GitHub `/user` 接口识别账号，并通过 `/copilot_internal/user` 接口读取额度；后者是 GitHub 未公开文档的接口，未来可能变化。

插件不会读取、保存或记录认证令牌。额度请求在守护进程所在设备上发往 GitHub。目前不支持 GitHub Enterprise 数据驻留主机。
