# OpenCode Integration

Signet connector for [OpenCode](https://github.com/anomalyco/opencode).

## What It Does

Integrates Signet's memory system with OpenCode via its plugin system.

- Bundles and writes `signet.mjs` plugin to `~/.config/opencode/plugins/`
- Generates `AGENTS.md` from identity files in your agent workspace
- Registers the plugin in OpenCode's configuration (`opencode.json` / `opencode.jsonc` / `config.json`)
- Symlinks the skills directory for tool access
- Migrates away from the legacy `memory.mjs` approach on install/uninstall
- Preserves JSONC comments and formatting while applying targeted config updates
- Registers `mcp.signet` as a local server that runs `signet connector mcp opencode`; the connector registry holds the daemon URL and credential, not the config
- Normalizes `memory_search` requests through Signet's canonical recall contract; `scope` accepts an exact daemon memory scope such as `world:alpha`

## Installation

```bash
signet connect opencode
```

For a remote daemon, run `signet login --url <url>` first; `signet connect`
then stores a device-bound key for OpenCode in an owner-only key file. To use an
already issued device-bound OpenCode connector key instead, pipe it with
`--api-key-stdin`. Signet rejects
`--api-key` so keys never appear in argv.

Interactive setup can also detect OpenCode and offer to configure it. The npm
installer runs the same connector:

```bash
npx -y @signetai/connector-opencode install
```

With `--url` or `--api-key-stdin`, the installer hands off to
`signet connect opencode`. The installer does not include the Signet CLI. When
it finds no existing or installed launcher, the MCP entry it writes runs
`signet` from `PATH`, so install the CLI first or set `SIGNET_CLI_PATH`.

## Uninstallation

The connector package exposes programmatic cleanup that removes the plugin file and configuration entries. Your memories are preserved in the Signet daemon.

## Package

| Field | Value |
|-------|-------|
| Package | `@signetai/connector-opencode` |
| License | Apache-2.0 |

## Architecture

```
~/.config/opencode/plugins/signet.mjs       <-- bundled plugin
~/.config/opencode/opencode.jsonc           <-- plugin and MCP registered here by default
~/.config/opencode/AGENTS.md           <-- generated only for a local managed identity
~/.agents/                             <-- Signet workspace (optional for remote installs)
```

The connector extends `BaseConnector` from `@signet/connector-base` and ships a self-contained plugin bundle that OpenCode auto-discovers from its plugins directory.
