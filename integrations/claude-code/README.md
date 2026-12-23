# Claude Code Integration

Signet connector for [Claude Code](https://docs.anthropic.com/en/docs/claude-code).

The connector installs Signet command hooks and an MCP server in Claude Code. The hooks send session, prompt, tool, compaction, and stop events to the Signet daemon, so each session gets Signet context and recall and each turn is recorded. The hooks capture transcripts and send hook events; they do not write memories. The MCP server lets the agent search and save memory when it decides to.

Full guide: [Claude Code harness docs](https://docs.signetai.sh/harnesses/claude-code/).

## Connect

```bash
signet connect claude-code
```

`signet connector install claude-code` does the same thing, and `signet setup` installs the connector when you select Claude Code. Remove it with `signet disconnect claude-code`. When `~/.claude/settings.json` exists, disconnect removes the Signet entries and then fails its own verification ([#2481](https://github.com/Signet-AI/signetai/issues/2481)).

The package also ships a standalone installer: `npx -y @signetai/connector-claude-code [install|status|uninstall]`. With `--url` or `--api-key-stdin`, it runs `signet connect claude-code`, so a remote install still needs the Signet CLI.

## Files it changes

| Path | Change |
|---|---|
| `~/.claude/settings.json` | Adds Signet hooks on `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PreCompact`, `SessionEnd`, and `Stop`. Your own hooks are kept. |
| `~/.claude.json` | Sets `mcpServers.signet` to a stdio server that runs `signet connector mcp claude-code`. If the file is not valid JSON, connect skips this entry and still reports success ([#2483](https://github.com/Signet-AI/signetai/issues/2483)). |
| `~/.claude/skills/<name>` | One symlink per skill directory in `<workspace>/skills`. |
| `~/.claude/CLAUDE.md` | Deleted only if Signet generated it. |

The connector does not write `CLAUDE.md` or other identity files. Identity and memory reach Claude Code through the session-start hook.

## Develop

| Task | Command |
|---|---|
| Build | `bun run build` in `connector/`. The root `bun run build` builds its dependencies first. |
| Typecheck | `bun run typecheck` in `connector/` |
| Test | `bun run test:hermetic ./integrations/claude-code` from the repo root |

| Field | Value |
|---|---|
| Source package | `@signet/connector-claude-code` (`connector/`) |
| Published as | `@signetai/connector-claude-code` |
| License | Apache-2.0 |
