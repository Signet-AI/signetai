---
title: "Shared memory for Hermes Agent and OpenClaw"
description: "Connect Hermes Agent and OpenClaw to one self-hosted Signet daemon and let each recall what the other saved."
---

Signet gives Hermes Agent and OpenClaw self-hosted AI memory that both can share. Connect both to the same Signet daemon, then give their agents shared access. The memory lives in your Signet workspace, not inside either tool.

This guide assumes Signet is installed and running. If it isn't, follow [Install Signet](/getting-started/install/) and [Set up Signet](/getting-started/setup/) first.

## Connect both harnesses

On the machine that runs the daemon, with Hermes Agent and OpenClaw installed:

```bash
signet connect hermes-agent
signet connect openclaw
```

`signet connect openclaw` also makes your Signet workspace OpenClaw's agent workspace. To keep OpenClaw's own workspace, or to see what each command changes, read the harness pages first:

- [Hermes Agent](/harnesses/hermes-agent/)
- [OpenClaw](/harnesses/openclaw/)

Restart both tools.

## Let OpenClaw read shared memory

These steps are for a personal Signet. In an [organization](/organization/), access follows [classifications](/classifications/) instead.

Hermes Agent normally uses Signet's `default` agent, which can read other agents' memories. OpenClaw uses a Signet agent named after its own agent, normally `main`, which starts out reading only its own.

Start one OpenClaw session so that Signet registers the agent, then give it shared access. If `signet agent list` shows a different name for it, use that instead of `main`:

```bash
signet agent list
signet agent set main --memory shared
```

If you run several OpenClaw agents, repeat the second command for each one in the list.

## Check that memory is shared

1. In a Hermes Agent session, ask it to remember something specific, for example "Remember that the staging database is on port 5433."
2. Start an OpenClaw session and ask: "Which port is the staging database on?"
3. If the answer doesn't come back, search for it yourself:

   ```bash
   signet recall "staging database port"
   ```

   If `signet recall` finds the memory but OpenClaw doesn't, check that `signet agent list` shows `shared` for OpenClaw's agent, then run `signet doctor` to check the plugin.

## Keep agents separate when you need to

In a personal Signet, to stop OpenClaw from reading other agents' memories, set its agent back to `isolated`:

```bash
signet agent set main --memory isolated
```

To do the same for Hermes Agent, give it an agent of its own:

```bash
signet connect hermes-agent --agent hermes
signet agent set hermes --memory isolated
```

Restart Hermes Agent. The new agent reads only its own memories, so it no longer sees what Hermes saved as `default`.

To share within a smaller set of agents, use a named group. See [Memory and recall](/memory/#who-can-see-what).

## Run it on a server

Your self hosted AI memory doesn't have to run on the machine you work on. The daemon can run on a server you control; see [Self-hosting](/self-hosting/). To connect Hermes Agent and OpenClaw to it from another machine, see [Remote connectors](/remote-connectors/).
