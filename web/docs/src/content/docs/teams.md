---
title: "Teams"
description: "Legacy team mode: one unclaimed team daemon with a shared admin password and named API keys. Use organization mode for new setups."
---

Team mode runs one Signet daemon in `team` auth mode without claiming it as an organization. Everyone shares one admin password, and each client gets a named API key.

**Use [organization mode](/organization/) instead for anything new.** It gives each person an account, connects harnesses with `signet connect`, and keeps sensitive material private with classifications.

| | Teams (this page) | [Organization](/organization/) |
|---|---|---|
| Sign-in | One shared admin password, or an API key | One account per person |
| Harnesses | Not supported by `signet connect` | `signet login` and `signet connect` |
| Credentials | API keys you hand out by name | Per-person sessions, devices, and keys |

Claiming the daemon turns it into an organization. See [Upgrade an existing team workspace](/organization/setup/#upgrade-an-existing-team-workspace).

For modes, roles, token lifetimes, and rate limits, see [Authentication](/auth/).

## What you get

- One daemon and one workspace that every key reads and writes, within the key's role and agent.
- A credential check on every request, including requests from the daemon host.
- Dashboard sign-in with the admin password or with an API key.
- API keys you can name, scope to an agent, give a role and an expiry, and revoke.

There are no per-person accounts. An API key identifies a key, not a person, so name each key after the person and device that use it.

## Before you start

- A machine your teammates can reach, on a private network or tailnet, or a public server behind HTTPS.
- The Signet CLI and a workspace on that machine.
- A secret manager for the admin password and the keys you hand out.

Off a private network, serve the daemon over HTTPS, because requests carry passwords and API keys. The [Docker deployment](/self-hosting/) includes a Caddy proxy that terminates TLS.

## 1. Put the daemon in team mode

In the workspace `agent.yaml` on the daemon machine:

```yaml
network:
  mode: tailscale

auth:
  mode: team
```

`network.mode: tailscale` makes the daemon reachable beyond localhost. Check `binding.addresses` in `GET /health` to see which addresses it bound. See [Network binding](/daemon/#network-binding) for other ways to bind it.

Use `team`, not `hybrid`. In `hybrid` mode, a request that reaches the daemon through a tunnel or port forward needs no credential. See [Modes](/auth/#modes).

An unclaimed `team` daemon also prints an organization setup URL and writes a one-time token to `runtime/setup-token`. Ignore them to stay in team mode. Anyone with the token can [claim the daemon](/organization/setup/#claim-the-organization), so keep the workspace private.

The Docker deployment already runs in team mode. Get the first admin credential from [First admin credential](/self-hosting/#first-admin-credential), then continue at step 3.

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

## 3. Sign in as the admin

Open the daemon's address in a browser, for example `http://signet-host:3850` or your HTTPS domain. Sign in with the admin username and password. [Dashboard: Signing in](/dashboard/#signing-in) describes the session notices and the topbar menu.

Behind a reverse proxy, list the proxy's address in `auth.trustedProxies` first. Otherwise sign-in is refused with `403 org_policy`. See [Reverse proxies and browser origins](/auth/#reverse-proxies-and-browser-origins).

## 4. Create a key for each person and device

In the dashboard, open **Settings → API keys** and fill in the form:

- **Name**: the person and device, for example `alice-laptop`.
- **Role**: **Agent** reads and writes memories. **Read-only** can only recall. **Operator** and **Admin** add more permissions. See [Roles and scopes](/auth/#roles-and-scopes).
- **Agent**: the agent the key may use. Fill it in for every role except **Admin**.
- **Expires**: 90 days (the default), 30 days, 1 year, or never.

Select **Create key**. The key is shown once. Send it to the person through your secret manager. The list below the form shows each key's role, agent, last use, and expiry.

### From the command line

To create keys from a script, call the API. On the daemon machine, with `SIGNET_ADMIN_USERNAME` and `SIGNET_ADMIN_PASSWORD` exported from your secret manager, exchange the password for an admin session:

```bash
export SIGNET_API_KEY="$(
  jq -n '{username: env.SIGNET_ADMIN_USERNAME, password: env.SIGNET_ADMIN_PASSWORD}' |
    curl -fsS -X POST http://127.0.0.1:3850/api/auth/login \
      -H 'content-type: application/json' --data @- |
    jq -r .token
)"
```

Then create one key per person and device. Set both `agentId` and `scope.agent`:

```bash
jq -n '{name: "alice-laptop", role: "agent", agentId: "alice", scope: {agent: "alice"},
        expiresAt: "2027-01-01T00:00:00Z"}' |
  curl -fsS -X POST http://127.0.0.1:3850/api/auth/api-keys \
    -H "authorization: Bearer $SIGNET_API_KEY" \
    -H 'content-type: application/json' --data @- |
  jq -r .apiKey.key
```

The key is printed once. `signet api-key list` and `signet api-key revoke <id-or-prefix>` work with the same `SIGNET_API_KEY`.

Key management is limited to 10 requests a minute by default. See [Rate limits](/auth/#rate-limits).

## 5. Teammates connect

**Browser.** Open the daemon's address, select **Use an API key instead**, and paste the key.

**CLI.** Set the daemon address and the key, loaded from a secret manager:

```bash
export SIGNET_DAEMON_URL=https://signet.example.com
export SIGNET_API_KEY='load-this-from-a-secret-manager'
signet dashboard
```

`signet dashboard` opens the team daemon already signed in. Commands that do not support a remote daemon refuse and ask for `--local`. To keep the address, set `daemon.url` in `~/.config/signet/config.yaml`. `SIGNET_DAEMON_URL` takes precedence.

**Harnesses.** `signet connect` cannot connect a harness to an unclaimed team daemon. [Claim it as an organization](/organization/setup/#claim-the-organization) and follow [Remote connectors](/remote-connectors/).

## What non-admin keys see

With an **Agent** or **Read-only** key:

- Home and Memory work within the key's role and agent.
- Dreams, and the Connectors, Network, Inference, Secrets, API keys, Logs, and Advanced settings, show that they require the `admin` permission.
- The daily brief is not generated, because generating it needs the `admin` permission.

## Remove someone's access

Revoke their key in **Settings → API keys**, or with `signet api-key revoke <id-or-prefix>`.

The key stops working for the CLI and new sign-ins. A dashboard session already started with the key keeps working until it expires, at most `auth.sessionTokenTtlSeconds` (24 hours by default). To end every session at once, rotate the signing secret. That signs everyone out, including the admin. See [Rotate and recover](/auth/#rotate-and-recover).

## Troubleshooting

**The sign-in screen says "Password sign-in is not configured on this daemon."**
The daemon has no admin password. Set the hash in `agent.yaml` as in step 2 and restart. API-key sign-in still works.

**"Too many attempts. Try again in 42s."**
Sign-in is limited to 5 attempts a minute per username and client address. Wait for the countdown.

**A key gets `401 empty_scope`.**
The key has no agent, because the dashboard's **Agent** field was left empty ([#2400](https://github.com/Signet-AI/signetai/issues/2400)) or it was made with `signet api-key create` ([#2399](https://github.com/Signet-AI/signetai/issues/2399)). Revoke it and create a new one with an agent, as in step 4.

**Keys get `401 empty_scope` after you claim the daemon.**
Keys created on the unclaimed daemon stop working when you claim it ([#2398](https://github.com/Signet-AI/signetai/issues/2398)). Have each person sign in to the organization, and issue new credentials.

**`signet dashboard` opens a local daemon instead of the team one.**
Check that `SIGNET_DAEMON_URL` is exported in that shell, or that `daemon.url` is set as in step 5.

**`signet dashboard` says "No Signet daemon answered at …".**
The address is wrong or unreachable from this machine. Test it with `curl -i <address>/health`.

**A key is rejected.**
Call `/api/auth/whoami` with it. `"authenticated": true` means the key works. Otherwise `error` gives the reason, such as `api key revoked` or `api key expired`. See [Check a credential](/auth/#check-a-credential).
