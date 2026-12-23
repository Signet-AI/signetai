# @signet/connector-kimi

Signet connector for [Kimi Code (Kimi CLI)](https://github.com/MoonshotAI/kimi-cli).

The connector adds Signet lifecycle hooks to Kimi's `config.toml`, registers the Signet MCP server in Kimi's `mcp.json`, and links the workspace skills into the Kimi home. The hooks send session and prompt events; they do not write memories. The MCP server lets the agent search and save memory when it decides to.

The `SessionStart` and `UserPromptSubmit` hooks fail today: they pass a `--kimi-json` flag that `signet hook` does not accept ([#2350](https://github.com/Signet-AI/signetai/issues/2350)). Until that is fixed, Kimi sessions get no automatic context or recall.

Full guide: [Kimi harness docs](https://docs.signetai.sh/harnesses/kimi/).

## Connect

```bash
signet connect kimi
```

`signet connector install kimi` does the same thing, and `signet setup` installs the connector when you select Kimi. Remove it with `signet disconnect kimi`. Disconnect removes the hooks, the MCP entry, links to a Signet workspace's skills, and links in the Kimi home that point to a same-named directory in a Signet workspace, even ones you made. A real `skills` directory, your own files, and links to other places stay.

The package also ships a standalone installer: `npx -y @signetai/connector-kimi [install|status|uninstall]`. With `--url` or `--api-key-stdin`, it runs `signet connect kimi`, so a remote install still needs the Signet CLI.

## Kimi home

The connector writes to the first of these that applies: `KIMI_SHARE_DIR`, `KIMI_CODE_HOME`, `~/.kimi` if it exists, `~/.kimi-code` if it exists, then `~/.kimi`. Set the same variable for `signet connect` that Kimi uses.

## Files it changes

| Path in the Kimi home | Change |
|---|---|
| `config.toml` | Adds `[[hooks]]` entries for `SessionStart`, `UserPromptSubmit`, and `SessionEnd`. Other sections and your own hooks are kept. |
| `mcp.json` | Sets `mcpServers.signet` to run `signet connector mcp kimi`. If the file is not valid JSON, connect skips the entry with a warning. |
| `skills` | A symlink to `<workspace>/skills`. If `skills` is already a directory, workspace skill directories are linked into it instead, except where the name is taken. Links to another Signet workspace's skills are removed first. No other workspace directory is linked, and connect removes links in the Kimi home to other Signet workspace directories. |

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
