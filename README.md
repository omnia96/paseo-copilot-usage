# Paseo Copilot Usage

A server-only Paseo usage source for GitHub Copilot. It queries the local GitHub Copilot CLI (`copilot`) to display the active account's AI credits or premium-request quota, code-completion allowance, usage progress, and reset date in Paseo's Usage view.

## Requirements

- Paseo 0.22.4 or later.
- GitHub Copilot CLI (`copilot`) installed on the daemon host and authenticated (for example via `copilot login`).

## Data and limitations

The plugin starts `copilot --headless --stdio --no-auto-update` on the daemon host and calls its JSON-RPC methods `auth.getStatus` and `account.getQuota`—the same backend data shown by Copilot CLI's `/usage` command. It does not require GitHub CLI (`gh`) and does not read, save, or log token values; Copilot CLI handles authentication and quota requests. Because `copilot --headless --stdio` is an internal RPC interface, its response shape may change in future Copilot CLI releases.

## Development

Run `npm install` and `npm run typecheck` from this directory. The plugin uses Paseo-provided server APIs and has no runtime npm dependencies.

The Copilot mark is derived from the GitHub Copilot icon in [Simple Icons](https://github.com/simple-icons/simple-icons), released under CC0 1.0.
