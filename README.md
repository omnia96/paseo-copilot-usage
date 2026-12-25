# Paseo Copilot Usage

A server-only Paseo usage source for GitHub Copilot. It displays the active GitHub CLI account's chat credits, code-completion allowance, premium-request status, and reported reset date in Paseo's Usage view.

## Requirements

- Paseo 0.22.4 or later.
- GitHub CLI (`gh`) installed on the daemon host and authenticated to `github.com` with an account that has Copilot access.

## Data and limitations

The plugin uses `gh api /user` to identify the active account and `gh api /copilot_internal/user` to retrieve Copilot quota data. The quota endpoint is undocumented and may change. The plugin itself does not read, save, or log token values; GitHub CLI handles authentication. Requests are sent to GitHub from the daemon host. GitHub Enterprise data-residency hosts are not supported.

## Development

Run `npm install` and `npm run typecheck` from this directory. The plugin uses Paseo-provided server APIs and has no runtime npm dependencies.

The Copilot mark is derived from the GitHub Copilot icon in [Simple Icons](https://github.com/simple-icons/simple-icons), released under CC0 1.0.
