---
title: "Teams"
description: "Run one Signet daemon for a team, hand out API keys, and connect people's browsers, CLIs, and harnesses."
---

This guide sets up one Signet daemon that several people share. You run the daemon in `team` mode, sign in to the dashboard as the admin, and give each person and device its own API key. For the modes, roles, token lifetimes, and rate limits, see [Authentication](/auth/).

## What you get

- One daemon and one workspace that everyone reads and writes, within the role and agent scope of their key.
- A credential check on every request, including requests from the daemon host itself.
- Dashboard sign-in with the admin password or with an API key.
- API keys you can name, scope to an agent, give a role and an expiry, and revoke.

Signet has no per-person accounts. Password sign-in is one shared admin login. An API key identifies a key, not a person, so name each key after the person and device that use it.

## Before you start

- A machine your teammates can reach, on a private network or tailnet, or a public server behind HTTPS.
- The Signet CLI and a workspace on that machine.
- A secret manager for the admin password and the keys you hand out.

API keys travel in request headers, and password sign-in sends the username and password in the request body. Off a private network, serve the daemon over HTTPS. The [Docker deployment](/self-hosting/) includes a Caddy proxy that terminates TLS.

## 1. Put the daemon in team mode

In the workspace `agent.yaml` on the daemon machine:

```yaml
network:
  mode: tailscale

auth:
  mode: team
```

`network.mode: tailscale` binds the daemon to `0.0.0.0`, so it listens on every interface, not only the tailnet. [Remote connectors](/remote-connectors/#1-prepare-the-signet-daemon-machine) covers binding and firewall checks.

Use `team`, not `hybrid`. In `hybrid` mode, a request that comes through a reverse proxy, tunnel, or port forward that connects to the daemon over loopback looks local and needs no credential. See [Modes](/auth/#modes).

On a fresh Docker volume, the Docker deployment creates an `agent.yaml` with `auth.mode: team`. If you reuse an existing workspace, check its `auth.mode` and set it to `team` before you expose the service. Get the first admin credential from [First admin credential](/self-hosting/#first-admin-credential), then continue at step 3.

## 2. Set an admin password

Make a password hash with the snippet in [Password login configuration](/auth/#password-login-configuration), and add it to the same `agent.yaml`:

```yaml
auth:
  mode: team
  login:
    password:
      username: admin
      passwordHash: "pbkdf2-sha256$210000$<salt>$<digest>"
```

Restart the daemon so it also picks up the network mode from step 1:

```bash
signet daemon restart
```

The daemon also reads `SIGNET_ADMIN_PASSWORD` and `SIGNET_ADMIN_PASSWORD_HASH` from its environment. On Linux with a systemd user session, and on macOS, `signet daemon start` launches the daemon through the service manager. Variables set only in the shell that runs `signet daemon start` are not forwarded to it ([#2371](https://github.com/Signet-AI/signetai/issues/2371)), though on Linux the systemd user manager's own environment still applies. Put the hash in `agent.yaml` there.

## 3. Sign in as the admin

Open the daemon's address in a browser, for example `http://signet-host:3850` or your HTTPS domain. The dashboard shows a sign-in screen. Sign in with the admin username and password. [Dashboard: Signing in](/dashboard/#signing-in) describes the session notices and the topbar menu.

## 4. Create a key for each person and device

In the dashboard, open **Settings → API keys** and fill in the form:

- **Name**: the person and device, for example `alice-laptop`.
- **Role**: **Agent** reads and writes memories. **Read-only** can only recall. **Operator** and **Admin** add more permissions. See [Roles and scopes](/auth/#roles-and-scopes).
- **Agent**: optional. Restricts the key to one agent's memories. Leave it empty to give the key every agent within its role.
- **Expires**: 90 days (the default), 30 days, 1 year, or never.

Select **Create key**. The key is shown once, with a **Copy** button. Send it to the person through your secret manager. The list below the form shows each key's role, agent, last use, and expiry.

### From the command line

The CLI needs an admin credential to manage keys. On the daemon machine, with `SIGNET_ADMIN_USERNAME` and `SIGNET_ADMIN_PASSWORD` exported from your secret manager, exchange the password for an admin session. `jq` reads the credentials from the environment, so they do not appear in the process list:

```bash
export SIGNET_API_KEY="$(
  jq -n '{username: env.SIGNET_ADMIN_USERNAME, password: env.SIGNET_ADMIN_PASSWORD}' |
    curl -fsS -X POST http://127.0.0.1:3850/api/auth/login \
      -H 'content-type: application/json' --data @- |
    jq -r .token
)"
```

Then create one key per person and device:

```bash
signet api-key create \
  --name "alice-laptop" \
  --role agent \
  --agent-id alice \
  --expires-at 2027-01-01T00:00:00Z
```

| Flag | Meaning |
|---|---|
| `--name <name>` | Required. Up to 128 characters. |
| `--role <role>` | `admin`, `operator`, `agent`, or `readonly`. Default `agent`. |
| `--agent-id <id>` | Restricts the key to this agent. |
| `--expires-at <iso>` | ISO 8601 expiry. No expiry when omitted. |
| `--connector <name>` | Marks the key as a connector key, which limits it to `recall`, `remember`, and `documents`. |
| `--json` | Prints the response as JSON. |

The CLI prints the raw key once. `signet api-key list` shows every key with its status and last use.

Key management counts against the `admin` rate limit, 10 requests a minute by default. All password sign-ins share one budget. When you reach it, the dashboard shows how many seconds to wait.

## 5. Teammates connect

**Browser.** Open the daemon's address, select **Use an API key instead**, and paste the key. The dashboard exchanges the key for a browser session and stores only the session.

**CLI.** Set the daemon address and the key, loaded from a secret manager:

```bash
export SIGNET_DAEMON_URL=https://signet.example.com
export SIGNET_API_KEY='load-this-from-a-secret-manager'
signet dashboard
```

`signet dashboard` opens the team daemon already signed in. It gets a one-time code that expires after 60 seconds, and the page exchanges the code for a session, so the key itself is not put in the URL. Other CLI commands use the same two variables. To keep the address, set `daemon.url` in the local `agent.yaml` instead of `SIGNET_DAEMON_URL`. The variable takes precedence over `daemon.url`.

**Harness.** To connect Claude Code, Codex, OpenCode, or another harness, follow [Remote connectors](/remote-connectors/).

**The daemon machine itself.** In `team` mode, the CLI and harnesses on the daemon machine also need a key. Create one for them, set `SIGNET_API_KEY` in their environment, and reinstall their connectors as described in [Remote connectors](/remote-connectors/#3-install-the-connector).

## What non-admin keys see

The dashboard asks the daemon which permissions the key has. With an **Agent** or **Read-only** key:

- Home and Memory work within the key's role and agent scope.
- Dreams, and the Connectors, Network, Inference, Secrets, API keys, Logs, and Advanced settings, show that they require the `admin` permission. The settings list marks them **Admin**.
- The daily brief is not generated, because generating it needs the `admin` permission.

The daemon checks every request regardless of what the dashboard shows.

## Remove someone's access

Revoke their key in **Settings → API keys**, or from the CLI:

```bash
signet api-key list
signet api-key revoke <id-or-prefix>
```

The key stops working for the CLI, connectors, and new sign-ins. A dashboard session already started with the key keeps working until it expires, at most `auth.sessionTokenTtlSeconds` (24 hours by default). To end every session at once, rotate the signing secret. That signs everyone out, including the admin. See [Rotate and recover](/auth/#rotate-and-recover).

## Troubleshooting

**The sign-in screen says "Password sign-in is not configured on this daemon."**
The daemon has no `auth.login.password.passwordHash`, and no `SIGNET_ADMIN_PASSWORD` or `SIGNET_ADMIN_PASSWORD_HASH` reached its environment. Set the hash in `agent.yaml` as in step 2 and restart. API-key sign-in still works.

**"Too many attempts. Try again in 42s."**
Sign-in is limited to 5 attempts a minute per client address. Wait for the countdown.

**`signet dashboard` opens a local daemon instead of the team one.**
Check that `SIGNET_DAEMON_URL` is exported in that shell, or that `daemon.url` is set in the local `agent.yaml`.

**`signet dashboard` says "No Signet daemon answered at …".**
The address is wrong or unreachable from this machine. Test it with `curl -i <address>/health`.

**A key is rejected.**
Call `/api/auth/whoami` with it. `"authenticated": true` means the key works. Otherwise `error` gives the reason, such as `api key revoked` or `api key expired`. See [Check a credential](/auth/#check-a-credential).
