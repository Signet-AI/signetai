# Gemini CLI Integration

Signet connector for [Gemini CLI](https://github.com/google-gemini/gemini-cli).

The connector registers Signet's MCP server in Gemini CLI, writes your Signet identity into `~/.gemini/GEMINI.md`, and links your workspace skills. It installs no lifecycle hooks, so Signet gets no session, prompt, or session-end events from Gemini CLI and captures no transcripts. The agent reaches Signet only through MCP tools it chooses to call.

Full guide: [Gemini CLI harness docs](https://docs.signetai.sh/harnesses/gemini/).

## Connect

```bash
signet connect gemini
```

`signet connector install gemini` does the same thing, and `signet setup --harness gemini` installs the same files during setup. Remove it with `signet disconnect gemini`.

The package also ships a standalone installer: `npx -y @signetai/connector-gemini [install|status|uninstall]`. With `--url` or `--api-key-stdin`, it runs `signet connect gemini`, so a remote install still needs the Signet CLI.

## Files it changes

| Path | Change |
|---|---|
| `~/.gemini/settings.json` | Sets `mcpServers.signet` to run `signet connector mcp gemini`. If the file is not valid JSON, connect leaves it unchanged and skips the entry. |
| `~/.gemini/GEMINI.md` | Generated from the workspace `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, and `MEMORY.md`, in managed identity mode only. A `context.fileName` in `settings.json` can change the file name. |
| `~/.gemini/skills/<name>` | One symlink per skill directory in `<workspace>/skills`. |

The daemon does not rewrite `GEMINI.md` when your identity files change ([#2480](https://github.com/Signet-AI/signetai/issues/2480)). Run `signet connect gemini` again after you edit them.

## Develop

| Task | Command |
|---|---|
| Build | `bun run build` in `connector/`. The root `bun run build` builds its dependencies first. |
| Typecheck | `bun run typecheck` in `connector/` |
| Test | `bun run test:hermetic ./integrations/gemini` from the repo root |

| Field | Value |
|---|---|
| Source package | `@signet/connector-gemini` (`connector/`) |
| Published as | `@signetai/connector-gemini` |
| License | Apache-2.0 |
