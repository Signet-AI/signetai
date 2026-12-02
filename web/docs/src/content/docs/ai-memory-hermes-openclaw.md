---
title: "Shared memory for Hermes Agent and OpenClaw"
description: "Connect Hermes Agent and OpenClaw to one self-hosted Signet daemon so both read and write the same memory."
---

Signet gives Hermes Agent and OpenClaw self-hosted AI memory that both can share. Connect both to the same Signet daemon. Whatever one of them saves, the other can recall, and sessions from both feed the same Dreaming passes. The memory lives in your Signet workspace, not inside either tool.

This guide assumes Signet is installed and running. If it isn't, follow [Install Signet](/getting-started/install/) and [Set up Signet](/getting-started/setup/) first.

## Connect both harnesses

Install Hermes Agent and OpenClaw on the same machine as the daemon, then connect them from the dashboard or the CLI.

**Dashboard:** open **Settings → Connectors** and choose **Connect** next to Hermes Agent and OpenClaw. The setup walkthrough's **Harnesses** step does the same.

**CLI:**

```bash
signet connect hermes-agent
signet connect openclaw
```

The Hermes Agent connector installs a Python memory provider plugin and sets `memory.provider: signet` in the Hermes config. The OpenClaw connector installs the Signet runtime plugin and points OpenClaw at your Signet workspace. The harness pages list the files each one writes and what each hook does:

- [Hermes Agent](/harnesses/hermes-agent/)
- [OpenClaw](/harnesses/openclaw/)

To connect a harness on another machine to this daemon, see [Remote connectors](/remote-connectors/).

## Check that memory is shared

1. In a Hermes Agent session, ask it to remember something specific, for example "Remember that the staging database is on port 5433."
2. Start an OpenClaw session and ask: "Which port is the staging database on?"
3. If the answer doesn't come back, search for it yourself:

   ```bash
   signet recall "staging database port"
   ```

   If `signet recall` finds the memory but OpenClaw doesn't use it, check OpenClaw's connector health under **Settings → Connectors**.

## Keep agents separate when you need to

Each harness writes as the Signet agent it is configured with. When both use the same agent, they share everything. To give each its own memory while still sharing some of it, connect them as different agents and set each agent's read policy to `isolated`, `shared`, or a named group. See [Memory and recall](/memory/#who-can-see-what) and [Teams](/teams/).

## Run it on a server

Your self hosted AI memory doesn't have to run on the machine you work on. The daemon can run on a server you control, with both harnesses connecting over the network. See [Self-hosting](/self-hosting/) for Docker and systemd setups and [Auth](/auth/) for API keys.
