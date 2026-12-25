---
title: "ForgeCode"
description: "Register Signet's MCP server in ForgeCode and give it your identity files and skills. Forge has no lifecycle hooks."
---

The Signet connector for ForgeCode (`forge`) gives Forge:

- Signet's [MCP tools](/mcp/), through a `signet` entry in Forge's global `.mcp.json`.
- Your identity files, combined into Forge's global `AGENTS.md`.
- Your Signet skills, linked into Forge's global skills directory.

The connector installs no lifecycle hooks, so Forge gets no automatic context, recall, or transcript capture. The agent reaches Signet by calling an MCP tool, such as `memory_search` or `memory_store`.

## Requirements

- ForgeCode installed.
- Signet installed and its daemon running. See [Install](/getting-started/install/).
- A Signet workspace with your identity files.

## Connect

```bash
signet connect forge
```

`signet setup --non-interactive --harness forge` installs the same integration during setup. For a daemon on another machine, see [Remote connectors](/remote-connectors/). Flags for `signet connect` are listed in [CLI: integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

The connector writes into Forge's config directory: `FORGE_CONFIG` when set, otherwise `~/forge` if it exists, otherwise `~/.forge`.

| Path | What Signet writes |
|---|---|
| `<forge dir>/.mcp.json` | Adds or replaces the `mcpServers.signet` entry. Other servers and keys stay. |
| `<forge dir>/AGENTS.md` | Your identity files, combined. If you already have your own file there, it stays unchanged. See [Identity file sync](/harnesses/#identity-file-sync). |
| `<forge dir>/skills/<name>` | A link to each directory in `<workspace>/skills`. Your own skills are kept. |

Start a new Forge session after connecting so it loads the MCP server.

## What happens during a session

- Forge reads `AGENTS.md` as global instructions.
- The agent reads messages from other agents with `agent_message_inbox`. A message does not wake Forge.

## Configuration

`FORGE_CONFIG` sets the Forge config directory. Use the same value for Forge, `signet connect forge`, and the daemon. Other variables are in [Environment variables](/configuration/environment/). Which agent the MCP tools act for is in [Agent identity](/mcp/#agent-identity).

The daemon updates the generated `AGENTS.md` when your identity files change. After you add skills, run `signet sync`.

To move to another workspace, connect again with `--path`.

## Check that it works

1. Run `signet status` and confirm the daemon is running.
2. Run `forge mcp list` and look for `signet`.
3. Start Forge and ask it to search Signet memory. It should call `memory_search`.

## Disconnect

```bash
signet disconnect forge
```

Disconnect removes `mcpServers.signet`, the generated `AGENTS.md`, and the skill links it made. It then deletes the saved connection and its key file, and requests revocation of the key.

It leaves your other MCP servers, skills you added yourself, and everything stored in Signet.

## Troubleshooting

**`No valid Signet identity found at <path>`.** The workspace is missing identity files its `agent.yaml` requires. Run `signet setup`, or create the missing files, then connect again.

**`Failed to read ForgeCode MCP config`** or **`Forge MCP config field 'mcpServers' must be an object`.** `<forge dir>/.mcp.json` is not valid JSON or has an unexpected shape. Fix the file, then connect again.

**Forge shows no `signet` server.** Check that Forge and `signet connect forge` used the same config directory. If you set `FORGE_CONFIG` for Forge, set it when you connect too.

**Signet tools fail with an authorization error.** The saved credential was rejected. Run `signet login`, then `signet connect forge` again.
