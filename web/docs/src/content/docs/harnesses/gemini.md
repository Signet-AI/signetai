---
title: "Gemini CLI"
description: "Register Signet's MCP server in Gemini CLI and write your identity into GEMINI.md. The connector installs no lifecycle hooks."
---

The Gemini CLI connector registers Signet's MCP server in Gemini CLI, writes your Signet identity into `~/.gemini/GEMINI.md`, and links your workspace skills. It installs no lifecycle hooks. Signet therefore gets no session start, prompt, or session end events from Gemini CLI: there is no automatic recall on prompts, no live turn recording, and no transcript capture. The agent reaches Signet only through MCP tools it chooses to call, such as `memory_search` and `memory_store`.

## Requirements

- Gemini CLI.
- A running Signet daemon. `signet connect` contacts it before it changes any file.
- A local Signet workspace. With a managed identity, the identity files it requires must exist, or connect fails with "No valid Signet identity found".

## Connect

```bash
signet connect gemini
```

`signet setup --harness gemini` installs the same files during setup. See [Headless setup](/getting-started/setup/#headless-setup). Flags for `signet connect` are documented in [Integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

`npx -y @signetai/connector-gemini install` runs the same connector. With `--url` or `--api-key-stdin`, it hands off to `signet connect gemini`. A local install also needs a Signet launcher for the MCP entry it writes; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

### What connect changes

Signet always uses `~/.gemini`.

| Path | Change |
|---|---|
| `~/.gemini/settings.json` | Adds `mcpServers.signet`. Creates the file if it is missing |
| `~/.gemini/GEMINI.md` | Generated from your workspace identity, replacing any existing file. Managed identity mode only |
| `~/.gemini/skills/<name>` | One link per folder in the workspace `skills/` folder. Existing non-link entries are kept |

The MCP entry runs `signet connector mcp gemini`, which proxies to the daemon's `/mcp` endpoint with the credential stored for Gemini:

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

The launcher may be an absolute path or a Node or Bun invocation instead of `signet`; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers). If `settings.json` is not valid JSON, connect leaves it unchanged and skips the MCP entry. `signet connect` does not print that warning.

`GEMINI.md` is built from the workspace `AGENTS.md`, then `SOUL.md`, `IDENTITY.md`, `USER.md`, and `MEMORY.md`, under a "do not edit" header. It ends with an instruction to check for cross-agent messages at the start of each user turn with the `agent_message_inbox` MCP tool and acknowledge them with `agent_message_ack`. If `settings.json` sets `context.fileName`, Signet writes to the first name in that list instead, as long as it resolves inside `~/.gemini`. Connect replaces that file even if you wrote it yourself, so back it up first ([#2520](https://github.com/Signet-AI/signetai/issues/2520)). Connect writes no file when the workspace has no `AGENTS.md`. In other [identity modes](/configuration/workspace-identity/#identity-files), connect deletes a previously generated copy and writes none.

Signet owns `GEMINI.md`, but the daemon does not rewrite it when your identity files change ([#2480](https://github.com/Signet-AI/signetai/issues/2480)). Run `signet connect gemini` again after you edit them, or `signet sync` when `gemini` is listed under `harnesses` in `agent.yaml`.

If the workspace `AGENTS.md` still contains an old Signet-generated block, connect removes that block.

## What happens during a session

Nothing is sent automatically. Every Signet action is an MCP tool call made by the model, and an explicit `memory_store` call saves only the memory the agent asked to save. The tool list is on the [MCP page](/mcp/).

Cross-agent messages arrive only if the model follows the polling instruction in `GEMINI.md`. Gemini CLI sessions do not wake for direct messages. See [Cross-agent notifications](/hooks/#cross-agent-notifications).

## Check that it works

```bash
signet connector list
```

The output should include `gemini`, and `~/.gemini/settings.json` should contain `mcpServers.signet`. Start Gemini CLI and ask it to search Signet memory. It should call a Signet MCP tool.

## Disconnect

```bash
signet disconnect gemini
```

Disconnect removes `mcpServers.signet` from `settings.json`, and the `mcpServers` key when nothing else is left. It deletes `GEMINI.md` only when Signet generated it, and removes the skill links that point into the workspace `skills/` folder. It also deletes the stored Gemini connector key, if there is one, and requests its revocation. Everything already in Signet stays.

## Troubleshooting

**No Signet tools in Gemini CLI.** Check `~/.gemini/settings.json` for `mcpServers.signet`. If it is missing, make sure the file is valid JSON, then run `signet connect gemini` again.

**Connect fails with "No valid Signet identity found".** The workspace is in managed identity mode and is missing required identity files. Run `signet setup`, or connect with `--path` pointing at your workspace.

**Gemini CLI uses old identity text.** The daemon does not rewrite `GEMINI.md` when identity files change. Run `signet connect gemini` again, or `signet sync` when `gemini` is listed under `harnesses` in `agent.yaml`.
