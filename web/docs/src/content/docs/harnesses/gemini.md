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

Connect replaces your Gemini instruction file (`~/.gemini/GEMINI.md` by default), even one you wrote yourself. Back it up first ([#2520](https://github.com/Signet-AI/signetai/issues/2520)).

```bash
signet connect gemini
```

Selecting Gemini CLI during `signet setup` installs the same files. See [Headless setup](/getting-started/setup/#headless-setup). Flags for `signet connect` are in [Integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

`npx -y @signetai/connector-gemini install` runs the same connector. It still needs the Signet CLI.

| Path | Change |
|---|---|
| `~/.gemini/settings.json` | Adds `mcpServers.signet`. Creates the file if it is missing |
| `~/.gemini/GEMINI.md` | Generated from your workspace identity. See [Identity file sync](/harnesses/#identity-file-sync). If `settings.json` sets `context.fileName`, Signet writes to the first name in that list instead |
| `~/.gemini/skills/<name>` | One link per folder in the workspace `skills/` folder. Your own skills are kept |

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

Nothing is sent automatically. Every Signet action is an MCP tool call made by the model. The tool list is on the [MCP page](/mcp/).

`GEMINI.md` tells the agent to check for messages from other agents at the start of each turn. Gemini CLI sessions do not wake for direct messages. See [Cross-agent notifications](/hooks/#cross-agent-notifications).

## Configuration

After you edit your identity files, run `signet connect gemini` again, or `signet sync` when `gemini` is listed under `harnesses` in `agent.yaml`.

## Check that it works

```bash
signet connector list
```

The output should include `gemini`, and `~/.gemini/settings.json` should contain `mcpServers.signet`. Start Gemini CLI and ask it to search Signet memory. It should call a Signet MCP tool.

## Disconnect

```bash
signet disconnect gemini
```

Disconnect removes `mcpServers.signet`, the generated `GEMINI.md`, and the skill links that point into the workspace. It then deletes the stored connector key, if there is one, and requests its revocation. Everything already in Signet stays.

## Troubleshooting

**No Signet tools in Gemini CLI.** Check `~/.gemini/settings.json` for `mcpServers.signet`. If it is missing, make sure the file is valid JSON, then run `signet connect gemini` again.

**Connect fails with "No valid Signet identity found".** The workspace is missing required identity files. Run `signet setup`, or connect with `--path` pointing at your workspace.

**Gemini CLI uses old identity text.** Regenerate `GEMINI.md` as described under [Configuration](#configuration).
