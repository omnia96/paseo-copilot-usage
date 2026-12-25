Copilot Usage adds GitHub Copilot quota balances to Paseo's Usage view. It reports available chat credits, code completions, premium requests, and any reported quota reset date.

The daemon uses the active GitHub CLI account on github.com. Sign in with `gh auth login` and make sure that account has Copilot access. The plugin calls GitHub's `/user` endpoint to identify the account and `/copilot_internal/user` to read quota data. The latter is an undocumented GitHub endpoint and may change.

The plugin does not read, save, or log authentication tokens. Quota requests stay on the daemon host and are sent to GitHub. It does not support GitHub Enterprise data-residency hosts.
