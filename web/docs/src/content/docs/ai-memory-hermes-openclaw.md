---
title: "Shared memory for Hermes Agent and OpenClaw"
description: "Connect Hermes Agent and OpenClaw to one self-hosted Signet daemon so both read and write the same memory."
---

Signet gives Hermes Agent and OpenClaw self-hosted AI memory that both can share. Connect both to the same Signet daemon. Whatever one of them saves, the other can recall, and sessions from both feed the same Dreaming passes. The memory lives in your Signet workspace, not inside either tool.

This guide assumes Signet is installed and running. If it isn't, follow [Install Signet](/getting-started/install/) and [Set up Signet](/getting-started/setup/) first.

## Connect both harnesses

On the machine that runs the daemon, with Hermes Agent and OpenClaw installed:

```bash
signet connect hermes-agent
signet setup --non-interactive --harness openclaw
signet connect openclaw
```

The setup command installs the OpenClaw plugin package. `signet connect openclaw` also makes your Signet workspace OpenClaw's agent workspace.

Restart both tools. The harness pages list the files each command writes and what each hook does:

- [Hermes Agent](/harnesses/hermes-agent/)
- [OpenClaw](/harnesses/openclaw/)

## Check that memory is shared

1. In a Hermes Agent session, ask it to remember something specific, for example "Remember that the staging database is on port 5433."
2. Start an OpenClaw session and ask: "Which port is the staging database on?"
3. If the answer doesn't come back, search for it yourself:

   ```bash
   signet recall "staging database port"
   ```

   If `signet recall` finds the memory but OpenClaw doesn't use it, check OpenClaw's connector health in the dashboard under **Settings → Connectors**.

## Keep agents separate when you need to

Each harness writes as the Signet agent it is configured with. When both use the same agent, they share everything. To give each its own memory while still sharing some of it, connect them as different agents and set each agent's read policy to `isolated`, `shared`, or a named group. See [Memory and recall](/memory/#who-can-see-what) and [Teams](/teams/).

## Run it on a server

Your self hosted AI memory doesn't have to run on the machine you work on. The daemon can run on a server you control; see [Self-hosting](/self-hosting/). To connect Hermes Agent and OpenClaw to it from another machine, sign in and pass its URL to `signet connect`; see [Remote connectors](/remote-connectors/).
