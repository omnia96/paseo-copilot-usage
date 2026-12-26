Copilot Usage adds GitHub Copilot quota balances and usage bars to Paseo's Usage view. It reports available AI credits, code completions, premium requests, and any reported quota reset date.

The daemon queries the local GitHub Copilot CLI (`copilot --headless --stdio --no-auto-update`) using its `auth.getStatus` and `account.getQuota` JSON-RPC methods—the same quota source used by `/usage` in Copilot CLI. Install GitHub Copilot CLI on the daemon host and sign in with `copilot login` using an account that has Copilot access. GitHub CLI (`gh`) is not required.

The plugin does not read, save, or log authentication tokens. Copilot CLI handles authentication and sends quota requests from the daemon host to GitHub.
