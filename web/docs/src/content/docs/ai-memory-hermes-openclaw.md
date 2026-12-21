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

The Hermes Agent connector installs a Python memory provider plugin and sets `memory.provider: signet` in the Hermes config. `signet connect openclaw` registers the Signet runtime plugin, `signet-memory-openclaw`, in OpenClaw's config and sets OpenClaw's workspace to your Signet workspace. On a fresh setup it does not install the plugin package ([#2491](https://github.com/Signet-AI/signetai/issues/2491)), so also run `signet setup --non-interactive --harness openclaw`, then restart OpenClaw. The harness pages list the files each one writes and what each hook does:

- [Hermes Agent](/harnesses/hermes-agent/)
- [OpenClaw](/harnesses/openclaw/)

To connect Hermes Agent on another machine, see [Remote connectors](/remote-connectors/). For OpenClaw, the connector writes `daemonUrl: http://127.0.0.1:3850` into the plugin's entry (`plugins.entries.signet-memory-openclaw.config`) in OpenClaw's config, and `--url` doesn't change it ([#2341](https://github.com/Signet-AI/signetai/issues/2341)). Edit that `daemonUrl` to reach another machine. The plugin sends no API key, so it can't use a daemon that requires authentication yet.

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

Your self hosted AI memory doesn't have to run on the machine you work on. The daemon can run on a server you control; see [Self-hosting](/self-hosting/) and [Auth](/auth/). Hermes Agent can connect to it over the network with an API key. OpenClaw can reach it through its plugin's `daemonUrl`, but only when the daemon doesn't require authentication for those requests ([#2341](https://github.com/Signet-AI/signetai/issues/2341)).
