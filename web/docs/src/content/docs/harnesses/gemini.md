---
title: "Gemini CLI"
description: "Register Signet's MCP server in Gemini CLI and write your identity into GEMINI.md. The connector installs no lifecycle hooks."
---

The Gemini CLI connector registers Signet's MCP server in Gemini CLI, writes your Signet identity into `~/.gemini/GEMINI.md`, and links your workspace skills.

It installs no lifecycle hooks, so there is no automatic recall or transcript capture. The agent reaches Signet through MCP tools it chooses to call, such as `memory_search` and `memory_store`.

## Requirements

- Gemini CLI.
- A running Signet daemon. See [Install](/getting-started/install/).
- A local Signet workspace with your identity files.

## Connect

```bash
signet connect gemini
```

Selecting Gemini CLI during `signet setup` installs the same files. See [Headless setup](/getting-started/setup/#headless-setup). Flags for `signet connect` are in [Integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

| Path | Change |
|---|---|
| `~/.gemini/settings.json` | Adds `mcpServers.signet`. Creates the file if it is missing |
| `~/.gemini/GEMINI.md` | Generated from your workspace identity. If you already have your own file there, it stays unchanged. See [Identity file sync](/harnesses/#identity-file-sync). If `context.fileName` in `settings.json` is a list, Signet can use its first name instead |
| `~/.gemini/skills` | Links your workspace skills. Your own skills are kept |

The MCP entry looks like this. `signet` may be an absolute path or a Node or Bun command; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

```json
{
  "mcpServers": {
    "signet": {
      "command": "signet",
      "args": ["connector", "mcp", "gemini"]
    }
  }
}
```

## What happens during a session

Nothing is sent automatically. The tool list is on the [MCP page](/mcp/).

`GEMINI.md` tells the agent to check for messages from other agents at the start of each turn. Gemini CLI sessions do not wake for direct messages. See [Cross-agent notifications](/hooks/#cross-agent-notifications).

## Configuration

The daemon updates the generated `GEMINI.md` when your identity files change. After you add skills, run `signet sync`.

## Check that it works

```bash
signet connector list
```

The output should include `gemini`, and `~/.gemini/settings.json` should contain `mcpServers.signet`. Start Gemini CLI and ask it to search Signet memory. It should call a Signet MCP tool.

## Disconnect

```bash
signet disconnect gemini
```

Disconnect removes `mcpServers.signet`, the generated `GEMINI.md`, and the skill links it made. It then deletes the stored connector key, if there is one, and requests its revocation. Everything already in Signet stays.

## Troubleshooting

**Connect fails with "could not parse".** Signet could not read `~/.gemini/settings.json` as a JSON object, and connect changed nothing. Fix the file and connect again.

**Connect fails with "No valid Signet identity found".** The workspace is missing required identity files. Run `signet setup`, or connect with `--path` pointing at your workspace.

**Gemini CLI uses old identity text.** The daemon updates `GEMINI.md` only while it runs. Check `signet status`, or run `signet sync`.
