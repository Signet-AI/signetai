---
title: "Codex"
description: "Install the Signet plugin or hooks into Codex and the ChatGPT desktop Codex runtime, and see what each Codex hook sends to the daemon."
---

The Codex connector works with Codex and with the Codex runtime bundled in the ChatGPT desktop app. It adds Signet context at session start, recall on each prompt, messages from other agents, and Signet's MCP tools.

The hooks capture transcripts and send hook events. They do not write memories. [Dreaming](/pipeline/) does that later from completed transcripts.

## Requirements

- Codex CLI, or the ChatGPT desktop app with its bundled Codex runtime.
- A running Signet daemon. See [Install](/getting-started/install/).

## Connect

```bash
signet connect codex
```

`signet setup --harness codex` installs the same files during setup. See [Headless setup](/getting-started/setup/#headless-setup). Flags for `signet connect` are in [Integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

`npx -y @signetai/codex-plugin install` runs the same connector. It still needs the Signet CLI.

Restart Codex after connecting. Codex asks you to review new plugin hooks at startup. Trust the Signet hooks, or they do not run.

### What connect changes

`$CODEX_HOME` is `~/.codex` unless you set it. What Signet writes depends on whether it finds a Codex executable that supports `codex plugin`.

**Native plugin.** With a usable Codex executable, Signet:

- writes a local plugin marketplace to `$CODEX_HOME/.tmp/signet-plugin-marketplace/`. The plugin holds the hooks, the MCP server, and four skills: `signet-recall`, `signet-sessions`, `signet-ontology`, and `signet-save-note`;
- installs it with `codex plugin`, which records `[marketplaces.signet-local]` and `[plugins."signet@signet-local"]` in `config.toml`.

**Compatibility install.** Otherwise, Signet:

- adds its hooks to `$CODEX_HOME/hooks.json` and their trust entries to `config.toml`. Hooks from other tools stay in place;
- links your workspace skills into `$CODEX_HOME/skills`. Your own skills are kept;
- adds the MCP server to `config.toml`:

```toml
# Signet MCP server
[mcp_servers.signet]
command = 'signet'
args = ['connector', 'mcp', 'codex']
```

`signet` may be an absolute path or a Node or Bun command; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

Signet rewrites its own entries on every `signet connect codex`, and on `signet sync` when `codex` is listed under `harnesses` in `agent.yaml`.

## What happens during a session

| Codex hook | Signet route | Effect |
|---|---|---|
| `SessionStart` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Adds identity and memory context. When a local daemon is offline or times out, the hook adds your identity files instead |
| `UserPromptSubmit` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Records the prompt and adds the current time, plus recall when the prompt names a known entity. See [Why automatic recall is narrow](/hooks/#why-automatic-recall-is-narrow) |
| `PreToolUse` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | Adds unread messages from other agents |
| `Stop` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Reports the end of the turn. It does not close the session |
| `Stop` | [`POST /api/cross-agent/wake`](/api/sessions-hooks/#post-apicross-agentwake) | If a direct message is waiting, Codex continues with it. An idle Codex session does not wake. See [Direct-message wake](/hooks/#direct-message-wake) |

When Codex sessions close is in [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

The daemon also indexes Codex's own memory files under `~/.codex` as [sources](/sources/). It never changes them. The `signet_save_note` MCP tool saves a note for Codex's memory; see [MCP](/mcp/).

## Configuration

| Variable | Effect |
|---|---|
| `CODEX_HOME` | Codex state folder the connector writes to. Default `~/.codex` |
| `CODEX_CLI_PATH` | Codex executable to try first |
| `CODEX_APP_PATH`, `CHATGPT_APP_PATH` | Extra desktop app folders to search for a bundled Codex executable |
| `SIGNET_CODEX_DISABLE_NATIVE_PLUGIN` | `1` always uses the compatibility install |
| `SIGNET_SESSION_START_TIMEOUT`, `SIGNET_PROMPT_SUBMIT_TIMEOUT` | How long the session-start and prompt hooks wait. See [Hook timeouts](/configuration/environment/#hook-timeouts) |
| `SIGNET_BYPASS=1` or `SIGNET_NO_HOOKS=1` | Turns off every Signet hook |

Set the last two rows in the environment Codex starts from. After you change a timeout, also run `signet connect codex` again with the variable set. Other variables are listed in [Environment variables](/configuration/environment/).

To run Signet's background inference through Codex, see [Inference and routing](/configuration/inference-routing/).

## Check that it works

```bash
signet connector list
codex plugin list
```

`signet connector list` should include `codex`. For a native install, `codex plugin list` shows `signet` from the `signet-local` marketplace. For a compatibility install, `$CODEX_HOME/config.toml` contains `[mcp_servers.signet]`.

Start a Codex session and ask what it knows about you from Signet. The answer should draw on your identity files.

## Disconnect

```bash
signet disconnect codex
```

Disconnect removes the Signet plugin, hooks, MCP entry, and skill links from `$CODEX_HOME`. It then deletes the stored connector key, if there is one, and requests its revocation.

It keeps Codex's own memory files, everything already in Signet, and any session evidence still waiting to upload. Pass `--purge-outbox` to delete that evidence.

## Troubleshooting

**Signet hooks do not run in Codex or ChatGPT.** Restart Codex and trust the Signet hooks in the review prompt.

**Codex finds no Signet plugin.** The connector could not run `codex plugin` and used the compatibility install. Check for `[mcp_servers.signet]` in `config.toml`. To use the native plugin, set `CODEX_CLI_PATH` to a Codex executable that supports `codex plugin`, then run `signet connect codex` again.

**Session start is slow or returns only identity files.** The daemon did not answer in time. Check `signet status`, or raise `SIGNET_SESSION_START_TIMEOUT` as described under [Configuration](#configuration).
