---
title: "Codex"
description: "Install the Signet plugin or hooks into Codex and the ChatGPT desktop Codex runtime, and see what each Codex hook sends to the daemon."
---

The Codex connector gives Codex, including the Codex runtime bundled with the ChatGPT desktop app, Signet context at session start, entity-gated recall on each prompt, cross-agent messages before tool calls and at the end of each turn, and Signet's MCP tools. Codex's Stop hook marks the end of a turn, not the end of a session. The connector registers no compaction hooks. Signet does not extract memories during a session. [Dreaming](/pipeline/) writes memory later from completed transcripts.

## Requirements

- Codex CLI, or the ChatGPT desktop app with its bundled Codex runtime.
- A running Signet daemon. `signet connect` contacts it before it changes any file.

## Connect

```bash
signet connect codex
```

`signet setup --harness codex` installs the same files during setup. See [Headless setup](/getting-started/setup/#headless-setup). Flags for `signet connect`, including `--url`, `--agent`, and `--api-key-stdin`, are documented in [Integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

The npm installer runs the same connector:

```bash
npx -y @signetai/codex-plugin install
```

With `--url` or `--api-key-stdin`, that installer hands off to `signet connect codex`, so a remote install still needs the CLI. It rejects `--api-key`; pass a key on stdin with `--api-key-stdin`. A local install also needs a Signet launcher for the hooks and MCP entry it writes; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

### What connect changes

The connector first looks for a Codex executable that supports `codex plugin`. It checks `CODEX_CLI_PATH`, then the ChatGPT and Codex desktop app folders, then `PATH`. What it writes depends on the result.

**Native plugin.** When a usable Codex executable is found, Signet:

1. Writes a local marketplace to `$CODEX_HOME/.tmp/signet-plugin-marketplace/`. It holds the `signet` plugin: `.codex-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json`, and four skills (`signet-recall`, `signet-sessions`, `signet-ontology`, `signet-save-note`).
2. Runs `codex plugin marketplace add <that folder>` and `codex plugin add signet@signet-local`. Codex records the marketplace and plugin in `config.toml` as `[marketplaces.signet-local]` and `[plugins."signet@signet-local"]`.
3. Removes any earlier compatibility install: the `[mcp_servers.signet]` table in `config.toml` and Signet's entries in `$CODEX_HOME/hooks.json`.

Codex reviews new plugin hooks at startup. Choose to trust the Signet hooks. If you continue without trusting them, the plugin stays installed but its hooks do not run.

**Compatibility install.** When no usable Codex executable is found, or a `codex plugin` command fails, Signet instead:

1. Adds its hook groups to `$CODEX_HOME/hooks.json`. Hooks from other tools stay in place, and Signet identifies its own entries by their `signet hook` command.
2. Adds `[hooks.state."<hooks.json path>:<event>:<group>:<handler>"]` trust entries for those hooks to `config.toml`.
3. Writes a `[mcp_servers.signet]` table to `config.toml`:

```toml
# Signet MCP server
[mcp_servers.signet]
command = 'signet'
args = ['connector', 'mcp', 'codex']
```

4. Links `$CODEX_HOME/skills` to `<workspace>/skills`. If `$CODEX_HOME/skills` is already a directory, Signet links each workspace skill directory into it instead, skipping names that are already taken, and keeps your own entries. Links to another Signet workspace's skills are removed first.

In both modes, install removes links an earlier version created in `$CODEX_HOME` for other workspace directories. The MCP server is `signet connector mcp codex`, which proxies to the daemon's `/mcp` endpoint with the credential stored for Codex. The launcher may be an absolute path or a Node or Bun invocation instead of `signet`; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers). On Windows, Signet also writes a `signet-codex-hook-<hash>.cmd` wrapper under `.tmp/signet-plugin-marketplace/runtime/` and points `commandWindows` at it.

Signet owns the marketplace folder and its Signet entries in `hooks.json` and `config.toml`. It rewrites them on every `signet connect codex`, and on `signet sync` when `codex` is listed under `harnesses` in `agent.yaml`. If the workspace `AGENTS.md` still contains an old Signet-generated block, connect removes that block.

## What happens during a session

| Codex hook | Command | Signet route | Installed timeout |
|---|---|---|---|
| `SessionStart` | `signet hook session-start -H codex --codex-json` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | 20 s |
| `UserPromptSubmit` | `signet hook user-prompt-submit -H codex --codex-json` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | 7 s |
| `PreToolUse` | `signet hook notifications -H codex --hook PreToolUse --codex-json` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | 5 s |
| `Stop` | `signet hook session-end -H codex` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | 30 s |
| `Stop` | `signet hook wake -H codex --no-wait --hook-json` | [`POST /api/cross-agent/wake`](/api/sessions-hooks/#post-apicross-agentwake) | 5 s |

- **Session start** returns Signet's stable prefix and dynamic context as `hookSpecificOutput.additionalContext` with `suppressOutput: true`, so Codex adds it to the model context without printing it. If a local daemon is offline or times out, the hook returns your identity files from disk instead.
- **Prompt submit** returns recall only when the prompt names a known entity and the memory has not already been delivered in this context, plus the current time. See [Why automatic recall is narrow](/hooks/#why-automatic-recall-is-narrow).
- **Pre-tool-use** delivers unread cross-agent messages.
- **Stop** is a turn boundary. The `session-end` call does not close the session. The `wake` call claims a direct message that is already waiting and blocks the stop so Codex continues with it. Codex does not wake while idle. See [Direct-message wake](/hooks/#direct-message-wake).

Codex has no native final event that the connector uses. Sessions close through the stale-session sweep or an explicit Signet final reason. See [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

## Codex native memory

The daemon indexes Codex's own memory files, such as `memories/memory_summary.md`, `memories/MEMORY.md`, rollout summaries, and `automations/*/memory.md`, as sources. It reads them in place and never rewrites them. This indexing always reads `~/.codex` and ignores `CODEX_HOME` ([#2490](https://github.com/Signet-AI/signetai/issues/2490)). See [Sources](/sources/).

The `signet_save_note` MCP tool writes a markdown note to `memories/extensions/ad_hoc/notes/` under the daemon's `CODEX_HOME`, or `~/.codex` when it is unset. The full tool list is on the [MCP page](/mcp/).

## Configuration

| Variable | Effect |
|---|---|
| `CODEX_HOME` | Codex state folder the connector writes to. Default `~/.codex` |
| `CODEX_CLI_PATH` | Codex executable to try first |
| `CODEX_APP_PATH`, `CHATGPT_APP_PATH` | Extra desktop app folders to search for a bundled Codex executable |
| `SIGNET_CODEX_DISABLE_NATIVE_PLUGIN` | `1` always uses the compatibility install |
| `SIGNET_CODEX_FORCE_COMPAT_HOOKS` | `1` installs the native plugin and also writes compatibility hooks to `hooks.json` |
| `SIGNET_SESSION_START_TIMEOUT`, `SIGNET_PROMPT_SUBMIT_TIMEOUT` | Read at connect time to compute the `SessionStart` and `UserPromptSubmit` timeouts |

Connect computes the hook timeouts once. After you change a timeout variable, run `signet connect codex` again, and set the variable in the environment Codex starts from too. See [Hook timeouts](/configuration/environment/#hook-timeouts). `SIGNET_BYPASS=1` or `SIGNET_NO_HOOKS=1` in Codex's environment makes every Signet hook exit without contacting the daemon. All other variables are listed in [Environment variables](/configuration/environment/).

To run Signet's background inference through Codex, see [Inference and routing](/configuration/inference-routing/).

## Check that it works

```bash
signet connector list
codex plugin list
```

`signet connector list` should include `codex`. For a native install, `codex plugin list` shows `signet` from the `signet-local` marketplace. For a compatibility install, `$CODEX_HOME/config.toml` contains `[mcp_servers.signet]` and `$CODEX_HOME/hooks.json` contains `signet hook` commands.

Start a Codex session and ask what it knows about you from Signet. The answer should draw on your identity files.

## Disconnect

```bash
signet disconnect codex
```

Disconnect:

- runs `codex plugin remove signet@signet-local` and `codex plugin marketplace remove signet-local`;
- removes `[marketplaces.signet-local]`, `[plugins."signet@signet-local"]`, `[mcp_servers.signet]`, and Signet's hook trust entries from `config.toml`;
- removes Signet's entries from `hooks.json`, and deletes the file if nothing else remains;
- deletes `.tmp/signet-plugin-marketplace/`;
- removes the `skills` link, or the skill links inside `$CODEX_HOME/skills`, that point into the workspace, and any links an earlier version created in `$CODEX_HOME` for other workspace directories;
- deletes the stored Codex connector key, if there is one, and requests its revocation.

It keeps Codex's own memory files, any session evidence still waiting to upload (pass `--purge-outbox` to delete it), and everything already in Signet.

## Troubleshooting

**Signet hooks do not run in Codex or ChatGPT.** Restart Codex and trust the Signet hooks in the review prompt. A native plugin's hooks do not run until you trust them.

**Codex finds no Signet plugin.** The connector could not run `codex plugin` and used the compatibility install. Check for `[mcp_servers.signet]` in `config.toml`. To use the native plugin, set `CODEX_CLI_PATH` to a Codex executable that supports `codex plugin`, then run `signet connect codex` again.

**Session start is slow or returns only identity files.** The daemon did not answer within the session-start budget. Check `signet status`. Raise `SIGNET_SESSION_START_TIMEOUT` as described above.
