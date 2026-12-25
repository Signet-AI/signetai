---
title: "Remote Harness Connectors"
description: "Sign in once and connect each harness without putting credentials in its configuration."
---

This guide connects an agent harness on one machine, such as a laptop, VM, or server, to a Signet daemon that runs on another. The daemon keeps the memory, sessions, identity, and auth.

The remote daemon must be a claimed [organization](/organization/): `signet login` and `signet connect` use its device sign-in, which an unclaimed [Teams](/teams/) daemon does not offer. To set one up, see [Set up an organization](/organization/setup/).

A harness connects to one Signet daemon. Signet stores the target and credential itself, not in hook commands, MCP configuration, or harness environment settings. That connection takes precedence over `SIGNET_DAEMON_URL`. A remote connection never silently switches to the local daemon when the remote daemon is unavailable.

## 1. Prepare the Signet daemon machine

By default the daemon listens only on `127.0.0.1`. The recommended way to reach it from your other devices is `signet remote enable`, which keeps the daemon on loopback and puts `tailscale serve` HTTPS in front of it; see [A Signet for one person](/organization/setup/#a-signet-for-one-person). For a shared server, see [Host a new organization](/organization/setup/#host-a-new-organization).

For a direct tailnet bind instead, set the network mode and turn on `team` auth in the workspace `agent.yaml`, then restart the daemon:

```yaml
network:
  mode: tailscale

auth:
  mode: team
```

After the restart, check `binding.addresses` in `GET /health` to see which addresses the daemon bound. See [Network binding](/daemon/#network-binding). Use `team`, not `hybrid`: `hybrid` skips the credential check for requests that arrive through an SSH tunnel or port forward. See [Modes](/auth/#modes).

## 2. Sign in and connect

Your administrator supplies the URL of the organization and invites you. Use HTTPS or an encrypted private tunnel whenever possible: **HTTP sends API keys and session tokens in clear text.** The CLI prints a warning for a non-loopback HTTP address.

Install the Signet CLI and your harness on the client machine. Then run:

```bash
signet login --url https://signet.example.com
signet whoami
signet connect codex --agent alice
signet connector list --json
```

`login` prints a user code and opens the approval page in your browser. On a headless machine, add `--device-code` and open the printed URL on another device.

`connect` requests a separate key for the harness, bound to this device. Without `--agent`, the key uses your default write agent, normally your personal agent; `signet agent list` shows the agents you can name. The key is stored in a file only you can read. Restart the harness to load its integration. You do not need a second daemon or a local copy of the remote workspace.

Supported IDs: `claude-code`, `codex`, `forge`, `gemini`, `hermes-agent` (alias `hermes`), `kimi`, `muse-code`, `opencode`, `openclaw`, `oh-my-pi`, and `pi`.

The default local daemon works without a login:

```bash
signet connect claude-code
```

### Connect with an existing key

Automation that already holds a connector key can pipe it in:

```bash
signet connect codex --api-key-stdin
```

It must be a connector key for that harness. Never pass a key as a command argument or save it in a harness config.

## Rotate or disconnect

```bash
signet connector rotate codex
signet disconnect codex
```

Rotation installs a replacement key and then revokes the old one. If installation fails, the previous credential stays in place.

Disconnect uninstalls the integration, deletes its key file, and revokes the key on the server. If revocation fails, the command reports it and exits nonzero. Run `signet connector doctor` to retry once you are connected or signed in again.

Session evidence that has not been uploaded is kept by default. To delete it for this harness, run `signet disconnect codex --purge-outbox`.

## Hermes profiles

```bash
signet connect hermes-agent --profile work --agent alice
signet connector rotate hermes-agent --profile work
signet disconnect hermes-agent --profile work
```

Each profile has its own connection, key, and pending session evidence. In listings, profiles appear as `hermes-agent.<profile-home-hash>`. A profile name does not select a Signet agent; use `--agent` for that.

## Inspect and recover

```bash
signet connector list --json
signet connector doctor --json
signet auth devices
signet auth sessions
signet auth devices revoke <device-id>
signet auth sessions revoke <session-id>
signet logout
signet logout --all
```

- `list` reports each connection's target, agent, validity, expiry, and last use.
- `doctor` flags keys left in harness configs, unsafe key-file permissions, credential failures, and session evidence waiting to upload. It also retries pending revocations.
- `logout` revokes your current login session. `logout --all` also revokes your sessions on other devices. Neither removes an installed integration or its connector key; use `disconnect` for that.

If the daemon cannot be reached, `logout` still clears the local login and exits nonzero. Sessions on the server might still be active until you revoke them from a signed-in client.

When a session ends while the daemon is unavailable or your credential is rejected, Signet keeps a reference to the transcript and sends it later. Keep the original transcript file unchanged until then. After a rejected credential, sign in to the same instance and reconnect or run `doctor` to send it.

## Troubleshooting

- **Unavailable:** check the registered URL, server, TLS, firewall, and private network. Do not start a replacement local daemon.
- **401, or "Signet session expired, run `signet login`":** sign in again.
- **403:** inspect the JSON reason and ask an administrator to check your agent assignment or permissions.
- **No tools:** restart the harness and run `signet connector doctor`.
- **Exposed key:** have it revoked, reconnect, and run `doctor`. Removing a string from a local file does not revoke the server credential.

## Related

- [Authentication](/auth/): modes, roles, scopes, and rotation.
- [Organizations](/organization/) and [Manage people](/organization/people/#connect-a-harness): accounts, agents, and which agent a harness uses.
- [Harnesses](/harnesses/): harness-specific files and behavior.
- [CLI integrations and security](/cli/integrations-security/): login, sessions, and connector commands.
- [Self-hosting](/self-hosting/): Docker deployment with a TLS proxy.
- [Environment variables](/configuration/environment/): `SIGNET_DAEMON_URL`, `SIGNET_API_KEY`, and `SIGNET_BIND`.
