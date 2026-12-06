---
title: "Remote Harness Connectors"
description: "Connect Claude Code, Codex, Pi, OpenCode, and other harnesses on one machine to a Signet daemon on another."
---

This guide connects an agent harness on one machine, such as a laptop, VM, or server, to a Signet daemon that runs on another. The daemon keeps the memory, sessions, identity, and auth. The connector on the remote machine installs Signet's hooks, extension, or MCP server into the harness and points it at the daemon with `SIGNET_DAEMON_URL` and `SIGNET_API_KEY`.

To share one daemon between several people, set it up with [Teams](/teams/) first. This guide covers the machine-to-machine connection.

## What you need

- A running Signet daemon on the machine that holds your workspace.
- A network path from the remote machine to the daemon, for example a tailnet, a private LAN, or HTTPS through a reverse proxy.
- An admin credential on the daemon, to create API keys. See [Teams](/teams/#4-create-a-key-for-each-person-and-device).
- The harness installed on the remote machine.

The examples use `http://signet-host:3850` for the daemon. Replace it with your daemon's address, such as a tailnet name or `https://signet.example.com`. The address must be an origin: scheme, host, and port only, with no path.

Do not paste API keys into chat, issues, logs, screenshots, or shell history you share. The raw key is shown once, when it is created.

## 1. Prepare the Signet daemon machine

Check that the daemon runs:

```bash
signet daemon status --json
curl http://127.0.0.1:3850/health
```

By default the daemon listens only on `127.0.0.1`. To make it reachable from other machines, set the network mode and turn on `team` auth in the workspace `agent.yaml`:

```yaml
network:
  mode: tailscale

auth:
  mode: team
```

`network.mode: tailscale` binds the daemon to `0.0.0.0`, which is every interface, not only the tailnet. Tailnet ACLs only cover traffic that arrives over the tailnet. Also use a firewall or security group to close port 3850 on LAN and public interfaces. If you manage the daemon process yourself, `SIGNET_BIND=0.0.0.0` sets the bind address directly.

Use `team` mode for remote connectors. Every request then needs a key, including requests from the daemon machine. `hybrid` mode skips the check for requests from loopback, which includes anything forwarded by a proxy or tunnel that connects to the daemon over loopback. See [Modes](/auth/#modes).

`team` mode needs an admin credential before you can create keys. If you have none yet, set an admin password as in [Teams](/teams/#2-set-an-admin-password). Then restart the daemon:

```bash
signet daemon restart
signet daemon status --json
```

In `team` mode, `signet daemon status --json` confirms the daemon is running but shows `null` for the network fields ([#2383](https://github.com/Signet-AI/signetai/issues/2383)). Check them with an authenticated request instead, using an admin key or any key from [step 2](#2-create-a-key-for-the-connector):

```bash
curl -fsS http://127.0.0.1:3850/api/status \
  -H "Authorization: Bearer $SIGNET_API_KEY"
```

The response should show `"bindHost": "0.0.0.0"` and `"networkMode": "tailscale"`.

From the remote machine, check that the daemon answers and rejects requests without a key:

```bash
curl -i http://signet-host:3850/health
curl -i http://signet-host:3850/api/memories
```

The first request returns `200`. The second returns `401 Unauthorized`.

## 2. Create a key for the connector

Create one key for each machine and harness, so you can revoke one without affecting the others. Run this on any machine where `SIGNET_API_KEY` holds an admin credential and `SIGNET_DAEMON_URL` points at the daemon:

```bash
signet api-key create \
  --name "work-laptop-pi" \
  --connector pi \
  --agent-id pi-work-laptop
```

- `--connector` records the harness and limits the key to the `recall`, `remember`, and `documents` permissions.
- `--agent-id` restricts the key to one agent. Requests with the key use that agent by default, and a request for a different agent gets `403`. Pass the same agent id to the installer.
- `--role` and `--expires-at` work as in [Teams](/teams/#from-the-command-line).

You can also create the key in the dashboard under **Settings → API keys**. A dashboard key has no `--connector` permission limit, so its role alone applies.

The CLI prints the `sig_sk_...` key once. Store it in your password manager.

## 3. Install the connector

Install with the Signet CLI if the remote machine has it. Otherwise use the connector's npm package. The Kimi and Claude Code hooks run the `signet` CLI, so those harnesses need the CLI on the remote machine either way. Both install methods accept the same flags:

| Flag | Meaning |
|---|---|
| `--url <url>` | Daemon address. Sets `SIGNET_DAEMON_URL` for the install. |
| `--api-key <key>` | API key. Sets `SIGNET_API_KEY` for the install. |
| `--agent-id <id>` | Agent id for the connector. Sets `SIGNET_AGENT_ID` for the install. |
| `--path <path>` | Local Signet workspace path. Defaults to `SIGNET_PATH`, then `~/.agents`. |

The examples pass the key on the command line. To keep it out of shell history, leave out `--api-key` and export `SIGNET_API_KEY` from your secret manager before running the installer.

### With the Signet CLI

```bash
signet connector install pi \
  --url http://signet-host:3850 \
  --api-key sig_sk_... \
  --agent-id pi-work-laptop
```

`signet connect <harness>` does the same thing. Harness ids: `claude-code`, `codex`, `gemini`, `hermes-agent`, `kimi`, `muse-code`, `oh-my-pi`, `openclaw`, `opencode`, `forge`, `pi`. An unknown id prints a success line but installs nothing. ([#2375](https://github.com/Signet-AI/signetai/issues/2375))

`signet connect hermes --profile <name>` configures one Hermes profile instead. It ignores `--url`, `--api-key`, and `--agent-id`, so export `SIGNET_DAEMON_URL` and `SIGNET_API_KEY` before running it. ([#2374](https://github.com/Signet-AI/signetai/issues/2374))

### With a connector package

```bash
npx -y @signetai/connector-pi install \
  --url http://signet-host:3850 \
  --api-key sig_sk_... \
  --agent-id pi-work-laptop
```

| Harness | Package | Binary |
|---|---|---|
| Claude Code | `@signetai/connector-claude-code` | `signet-connector-claude-code` |
| Codex | `@signetai/connector-codex` | `signet-connector-codex` |
| Codex (same installer, other name) | `@signetai/codex-plugin` | `signet-codex-plugin` |
| ForgeCode | `@signetai/connector-forge` | `signet-connector-forge` |
| Gemini | `@signetai/connector-gemini` | `signet-connector-gemini` |
| Hermes Agent | `@signetai/connector-hermes-agent` | `signet-connector-hermes-agent` |
| Kimi | `@signetai/connector-kimi` | `signet-connector-kimi` |
| Muse Code | `@signetai/connector-muse-code` | `signet-connector-muse-code` |
| Oh My Pi | `@signetai/connector-oh-my-pi` | `signet-connector-oh-my-pi` |
| OpenClaw | `@signetai/connector-openclaw` | `signet-connector-openclaw` |
| OpenCode | `@signetai/connector-opencode` | `signet-connector-opencode` |
| Pi | `@signetai/connector-pi` | `signet-connector-pi` |

Each package also has `status`, which prints whether the connector is installed, and `uninstall`.

### Where the key is stored

The Codex, ForgeCode, Hermes Agent, Kimi, Muse Code, Oh My Pi, OpenCode, and Pi installers write the daemon address and key into the harness configuration they manage. Before writing the key, each one calls `/api/mode` on the daemon with a one-second timeout:

- If `requiresAuth` is `true`, it writes the key.
- If `requiresAuth` is `false`, it writes the configuration without a key, even if `SIGNET_API_KEY` is set.
- If the call fails or the response is invalid, it writes no key and prints a warning. Check the daemon address and connectivity, then run the installer again.

The Kimi installer writes the address and key into its hooks only, not into its MCP server entry. Also set `SIGNET_DAEMON_URL` and `SIGNET_API_KEY` in the environment Kimi starts from. Without them, the MCP tools use the local default address with no key.

A file that holds the key is written with mode `0600`. An existing file that group or others can read is changed to owner-only. The OpenCode installer keeps the key in a separate file instead of its config, and sets the MCP server to `<daemon>/mcp` with bearer auth.

The Claude Code and Gemini installers do not write the daemon address or key. Set `SIGNET_DAEMON_URL` and `SIGNET_API_KEY` in the environment the harness starts from. The Claude Code hooks run the `signet` CLI, so that machine also needs the CLI.

The OpenClaw plugin sends no credential, so it cannot use a daemon in `team` mode. ([#2341](https://github.com/Signet-AI/signetai/issues/2341))

Two installers have extra requirements:

- Muse Code refuses an `--agent-id` other than `default`.
- ForgeCode needs Signet identity files in the local workspace (`--path`).

## 4. Check the connection

From the remote machine:

```bash
export SIGNET_DAEMON_URL=http://signet-host:3850
export SIGNET_API_KEY='load-this-from-a-secret-manager'

curl -fsS "$SIGNET_DAEMON_URL/api/auth/whoami" \
  -H "Authorization: Bearer $SIGNET_API_KEY"
npx -y @signetai/connector-pi status
```

`whoami` should return `"authenticated": true`, with the key's role and scope in `claims`, for example `"scope": {"agent": "pi-work-laptop"}`. If `authenticated` is `false`, `error` gives the reason. See [Check a credential](/auth/#check-a-credential).

The dashboard's connector list inspects harness installs on the daemon machine only. It does not show connectors installed on other machines.

## 5. Start a new harness session

Harnesses load hooks, extensions, plugins, and MCP servers when a session starts. Start a new session after you install or reinstall a connector. A session that was already running keeps its old tools.

Then check that Signet works in the harness: ask it to recall a harmless fact, or save a test memory and delete it.

## Troubleshooting

**`curl /health` fails from the remote machine.**

- Check that the daemon runs: `signet daemon status --json`.
- Check that it is not bound only to localhost: `bindHost` should be `0.0.0.0`.
- Check firewall rules, tailnet ACLs, or security groups for TCP port 3850.
- Try the daemon machine's tailnet IP address instead of its name.

**Requests return `401 Unauthorized`.**

- Call `/api/auth/whoami` with the key and read `error`.
- Check that the key is not revoked or expired: `signet api-key list` on an admin machine.
- Check that the daemon address has no path after the port.
- If the key may have been copied wrong, create a new one and run the installer again.

**Requests for an agent return `403`.**
The key is scoped to a different agent. Install the connector with the same `--agent-id` as the key, or create a key for the agent you need.

**The harness starts, but no Signet tools appear.**

- Start a new harness session.
- Run the installer again to refresh the configuration it manages.
- For MCP-based harnesses, check that the harness MCP configuration has a `signet` server entry.
- If the installer warned that it could not reach `/api/mode`, it did not write the key. Fix the address and run it again.

**A key was exposed.**
Revoke it with `signet api-key revoke <id-or-prefix>` or in **Settings → API keys**, create a new key, and run the installer again on that machine.

## Related

- [Authentication](/auth/): modes, roles, scopes, and rotation.
- [Teams](/teams/): running one daemon for several people.
- [Harnesses](/harnesses/): harness-specific files and behavior.
- [Self-hosting](/self-hosting/): Docker deployment with a TLS proxy.
- [Environment variables](/configuration/environment/): `SIGNET_DAEMON_URL`, `SIGNET_API_KEY`, `SIGNET_AGENT_ID`, and `SIGNET_BIND`.
