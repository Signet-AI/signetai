---
title: "ForgeCode"
description: "Register Signet's MCP server in ForgeCode and give it your identity files and skills. Forge has no lifecycle hooks."
---

The Signet connector for ForgeCode (`forge`) gives Forge:

- Signet's MCP tools, through a `signet` entry in Forge's global `.mcp.json`. The tools are listed in [MCP](/mcp/).
- Your identity files, combined into Forge's global `AGENTS.md`.
- Your Signet skills, linked into Forge's global skills directory.

Forge support is partial. The connector installs no lifecycle hooks, so Forge gets no Signet context at session start, no automatic recall on prompts, no transcript capture, and no compaction handling. The agent reaches Signet only by calling an MCP tool, such as `memory_search` to recall or `memory_store` to save a memory.

## Requirements

- ForgeCode installed.
- Signet installed and its daemon running. See [Install](/getting-started/install/).
- A valid Signet identity in the workspace. With the default identity mode, the identity files your `agent.yaml` loads at startup must exist.

The connector does not check Forge's version.

## Connect

```bash
signet connect forge
```

`signet setup --harness forge` installs the same integration during setup. For a daemon on another machine, see [Remote connectors](/remote-connectors/). Flags for `signet connect` are listed in [CLI: integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

The connector writes into Forge's config directory. It uses the same directory Forge does: `FORGE_CONFIG` when set, otherwise `~/forge` if it exists, otherwise `~/.forge`.

| Path | What Signet writes |
|---|---|
| `<forge dir>/.mcp.json` | Adds or replaces the `mcpServers.signet` entry. Other servers and keys stay. |
| `<forge dir>/AGENTS.md` | Your workspace `AGENTS.md`, without any Signet block, followed by `SOUL.md`, `IDENTITY.md`, `USER.md`, and `MEMORY.md` sections. Signet owns this file. Its first line is `# Managed by Signet (@signet/connector-forge)`. |
| `<forge dir>/skills/<name>` | A symbolic link to each directory in `<workspace>/skills`. Existing links with the same name are replaced; other existing entries are skipped. |

The `signet` MCP entry runs `signet connector mcp forge`, which connects to the daemon with the credential saved by `signet connect`. The entry's `env` holds `SIGNET_PATH`, set to your workspace. It holds no API key. How the launcher command is chosen is in [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

`AGENTS.md` is written only when the workspace uses the default `managed` identity mode and has an `AGENTS.md`. Connect replaces an existing `<forge dir>/AGENTS.md` even if you wrote it yourself, so back it up first ([#2495](https://github.com/Signet-AI/signetai/issues/2495)). With another identity mode, connect deletes a Signet-generated `AGENTS.md` and writes none.

If your workspace `AGENTS.md` still has a Signet block from an older version, connect removes that block and keeps the rest of the file.

The connector is also published on npm as `@signetai/connector-forge`. `npx -y @signetai/connector-forge install` installs the integration without `signet connect`. With `--url`, it runs `signet connect forge` instead. Either way the MCP entry needs a Signet launcher; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

Start a new Forge session after connecting so it loads the MCP server.

## What happens during a session

Forge sends no events to Signet. There are no hook routes to list. In [Turn and final boundaries](/hooks/#turn-and-final-boundaries), Forge has no lifecycle hook emitter.

During a session:

- Forge reads `AGENTS.md` as global instructions. Its contents are a copy made at connect or sync time, not live memory.
- The agent can call Signet's MCP tools. Memories it stores with `memory_store` are saved. Signet receives no transcript from Forge.
- No hook delivers agent messages to Forge, and there is no wake. The agent reads messages with `agent_message_inbox`.

## Configuration

| Variable | Effect |
|---|---|
| `FORGE_CONFIG` | Forge config directory. Set it to the same value for Forge and for `signet connect forge`. |
| `SIGNET_HOOK_COMMAND`, `SIGNET_CLI_PATH` | Launcher written into the MCP entry. |

The full list is in [Environment variables](/configuration/environment/). Which agent the MCP tools act for is in [Agent identity](/mcp/#agent-identity).

`AGENTS.md` and the skill links do not update when your identity files or skills change. To refresh them, run `signet connect forge` again, or `signet sync` when `forge` is listed under `harnesses` in your `agent.yaml`.

To move to another workspace, run `signet disconnect forge` first, then connect with `--path`. Connecting again without disconnecting keeps the old `SIGNET_PATH` in `.mcp.json` ([#2496](https://github.com/Signet-AI/signetai/issues/2496)).

## Check that it works

1. Run `signet status` and confirm the daemon is running.
2. Run `signet connector list` and look for the `forge` entry.
3. Run `forge mcp list` and look for `signet`. `forge mcp show signet` shows the command.
4. Start Forge and ask it to search Signet memory. It should call `memory_search`.

## Disconnect

```bash
signet disconnect forge
```

Disconnect:

- Removes `mcpServers.signet` from `<forge dir>/.mcp.json`. If that leaves the file empty, it deletes the file.
- Deletes `<forge dir>/AGENTS.md` if Signet generated it.
- Removes skill links that point into the workspace `skills` directory, and removes `<forge dir>/skills` if it is then empty.
- Removes the saved connection and its key file, and requests revocation of the connector key.

It leaves your other MCP servers, skills you added yourself, and everything stored in Signet.

## Troubleshooting

**`No valid Signet identity found at <path>`.** The workspace is missing identity files its `agent.yaml` requires. Run `signet setup`, or create the missing files, then connect again.

**`Failed to read ForgeCode MCP config`** or **`Forge MCP config field 'mcpServers' must be an object`.** `<forge dir>/.mcp.json` is not valid JSON, is not a JSON object, or has an `mcpServers` value that is not an object. Fix the file, then connect again.

**Forge shows no `signet` server.** Check that Forge and `signet connect forge` used the same config directory. If you set `FORGE_CONFIG` for Forge, set it when you connect too. A `~/forge` directory takes precedence over `~/.forge`.

**Signet tools fail with an authorization error.** The saved credential was rejected. Run `signet login`, then `signet connect forge` again.
