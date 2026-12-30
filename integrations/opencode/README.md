# OpenCode Integration

Signet connector for [OpenCode](https://github.com/anomalyco/opencode).

- Installs the `signet.mjs` plugin in `~/.config/opencode/plugins/`
- Registers the plugin and Signet's MCP server in your OpenCode configuration
- Generates `AGENTS.md` when Signet manages your identity
- Links your workspace skills

## Installation

```bash
signet connect opencode
```

For a remote daemon, run `signet login --url <url>` first.

The npm installer runs the same connector. It does not include the Signet CLI, so [install the CLI](https://docs.signetai.sh/getting-started/install/) first:

```bash
npx -y @signetai/connector-opencode install
```

For a remote daemon, add `--url <url>` to this command.

See the [OpenCode guide](https://docs.signetai.sh/harnesses/opencode/) for configuration and troubleshooting.

## Uninstallation

`signet disconnect opencode` removes the plugin file and configuration entries. Your memories stay in Signet.

## Package

| Field | Value |
|-------|-------|
| Package | `@signetai/connector-opencode` |
| License | Apache-2.0 |
