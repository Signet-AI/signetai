# @signet/connector-kimi

Signet connector for [Kimi Code (Kimi CLI)](https://github.com/MoonshotAI/kimi-cli).

The connector adds Signet lifecycle hooks to Kimi's `config.toml`, registers the Signet MCP server in Kimi's `mcp.json`, and links the workspace skills into the Kimi home. The hooks send session and prompt events; they do not write memories. The MCP server lets the agent search and save memory when it decides to.

Full guide: [Kimi harness docs](https://docs.signetai.sh/harnesses/kimi/).

## Connect

```bash
signet connect kimi
```

`signet connector install kimi` does the same thing, and `signet setup` installs the connector when you select Kimi. Remove it with `signet disconnect kimi`. Disconnect removes the hooks, the MCP entry, and the skill links Signet made. Your own files, links, and `skills` directory stay.

The package also ships a standalone installer: `npx -y @signetai/connector-kimi [install|status|uninstall]`. With `--url` or `--api-key-stdin`, it runs `signet connect kimi`, so a remote install still needs the Signet CLI.

## Kimi home

The connector uses the first of these that applies:

1. `KIMI_SHARE_DIR` (older Kimi CLI), then `KIMI_CODE_HOME` (Kimi Code CLI).
2. The only one of `~/.kimi-code` and `~/.kimi` that exists.
3. When both exist, the one that has Signet connected.
4. `~/.kimi-code` if neither exists.

If both exist and both or neither have Signet, an interactive `signet connect kimi` or `signet disconnect kimi` asks. Every other run changes nothing and names both paths. One run changes one home.

## Files it changes

| Path in the Kimi home | Change |
|---|---|
| `config.toml` | Adds `[[hooks]]` entries for `SessionStart`, `UserPromptSubmit`, and `SessionEnd`. Other sections and your own hooks are kept. |
| `mcp.json` | Sets `mcpServers.signet` to run `signet connector mcp kimi`. If the file is not valid JSON, connect fails and undoes its changes. |
| `skills` | A symlink to `<workspace>/skills`. If `skills` is already a directory, workspace skill directories are linked into it instead, except where the name is taken. No other workspace directory is linked. The first connect after upgrading also removes links an older version made to a Signet workspace's directories. |

## Develop

| Task | Command |
|---|---|
| Build | `bun run build`. The root `bun run build` builds its dependencies first. |
| Typecheck | `bun run typecheck` |
| Test | `bun run test:hermetic ./integrations/kimi` from the repo root |

| Field | Value |
|---|---|
| Published as | `@signetai/connector-kimi` |
| License | Apache-2.0 |
