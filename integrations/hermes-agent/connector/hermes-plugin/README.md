# Signet Memory Provider for Hermes Agent

This is the `signet` memory provider plugin for Hermes Agent. It connects Hermes to a running [Signet](https://github.com/Signet-AI/signetai) daemon. The provider:

- adds Signet identity and memory context at session start
- sends each prompt to Signet and adds the recall to the same turn
- records each assistant reply with the daemon
- returns Signet's summary guidance before Hermes compresses context, and sends the summary after
- sends the session transcript when the session ends
- copies writes from Hermes's built-in memory tool into Signet
- registers memory, agent-messaging, and board tools

The provider captures transcripts and sends hook events. It does not write memories from transcripts; Signet decides later what becomes memory. The `memory_store` and `remember` tools save a memory when the agent calls them.

Full guide: [Hermes Agent harness docs](https://docs.signetai.sh/harnesses/hermes-agent/).

## Install

Install Signet and start its daemon, then run:

```bash
signet connect hermes-agent
```

This copies the provider into `<hermes home>/plugins/signet/` (and into a Hermes checkout when Signet finds one) and sets `memory.provider: signet` in the Hermes config. Add `--profile <name>` for a Hermes profile. Restart Hermes afterward. `signet doctor hermes` checks the install, and `signet disconnect hermes-agent` removes it and restores the previous provider.

Signet owns this directory and rewrites it on every install and on `signet sync`. Do not edit these files; changes are overwritten.

## Configuration

- **Daemon:** the URL and credential stored by `signet connect`. Without a stored entry, the provider uses `SIGNET_DAEMON_URL`, or `SIGNET_HOST` and `SIGNET_PORT`, and falls back to `http://127.0.0.1:3850`.
- **Agent:** the agent chosen with `signet connect hermes-agent --agent <id-or-name>`. Without one, the daemon's default agent. The provider does not read the `SIGNET_AGENT_ID` that the installer writes to Hermes's `.env` ([#2493](https://github.com/Signet-AI/signetai/issues/2493)).
- **Project:** `SIGNET_AGENT_WORKSPACE` when set. Otherwise `$SIGNET_PATH/agents/<agent>` (`SIGNET_PATH` defaults to `~/.agents`) when that directory exists and the agent is not `default`, and otherwise the Hermes working directory.

Other variables are listed in the [environment variable reference](https://docs.signetai.sh/configuration/environment/).

## Tools

| Tool | Purpose |
|---|---|
| `memory_search`, `recall` | Search memories |
| `signet_session_search` | Search Signet session transcripts. Named this way because Hermes has its own `session_search`. |
| `memory_store`, `remember` | Save a memory |
| `memory_get`, `memory_list` | Read memories |
| `memory_modify`, `memory_forget` | Edit or delete a memory |
| `agent_peers`, `agent_context_update`, `agent_session_inspect` | See and describe other agent sessions |
| `agent_message_send`, `agent_message_inbox`, `agent_message_ack` | Send and read agent messages |
| `board_list`, `board_read`, `board_post`, `board_update` | Use the Signet board |

## Turn timing

Before each turn, the provider waits up to 3 seconds for prompt recall. A slower answer arrives with the next turn instead. After a session switch such as `/new`, it first waits up to 2 seconds for the new session to start, and does not send the prompt if the session is not ready.

## Built-in memory writes

When Hermes's built-in memory tool commits a write, the provider applies it to Signet, one write at a time and in order:

- `add` saves a new memory tagged `hermes-builtin` and `memory` or `user`.
- `replace` saves a new memory that supersedes the Signet copy matching Hermes's `old_text`.
- `remove` deletes the Signet copy matching `old_text`. Deleted memories stay in history.

Each write carries a key derived from its contents and context, so a retried write does not create a duplicate. If `old_text` matches no Signet copy, the provider changes nothing.

## Development

The source is `integrations/hermes-agent/connector/hermes-plugin/` in the Signet repo. From the repo root:

```bash
bun run test:hermetic ./integrations/hermes-agent
python3 -m unittest discover -s integrations/hermes-agent/connector/hermes-plugin -p test_signet_transport.py
```
