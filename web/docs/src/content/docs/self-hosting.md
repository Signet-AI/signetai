---
title: "Self-Hosting"
description: "Run Signet with the first-party Docker Compose stack, mint the first admin credential, and back up and upgrade the workspace volume."
---

The first-party Docker deployment in `deploy/docker/` runs one Signet daemon behind a Caddy reverse proxy. Caddy is the only service with published host ports.

## What the stack runs

| Service  | Image                                                  | Network                                                                                       |
| -------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `signet` | `ghcr.io/signet-ai/signet:${SIGNET_IMAGE_TAG:-latest}` | Daemon listens on `0.0.0.0:3850` inside the Compose network. Port 3850 is not published.      |
| `caddy`  | `caddy:2.9-alpine`                                     | Publishes `SIGNET_HTTP_PORT` (default 80) and `SIGNET_HTTPS_PORT` (default 443); proxies to `signet:3850`. |

- Caddy starts only after the `signet` container reports healthy.
- The workspace lives in the `signet_data` volume, mounted at `/data/agents` (`SIGNET_PATH`). The Compose project is named `signet`, so Docker names the volume `signet_signet_data`.
- The workspace volume holds `agent.yaml`, `workspace-layout.json`, `data/signet.db`, and `runtime/` (including `runtime/auth-secret` and `runtime/logs/`).
- Caddy keeps its certificates and state in the `caddy_data` and `caddy_config` volumes.

## Start the stack

```bash
cd deploy/docker
cp .env.example .env
```

Then either build the image from this checkout:

```bash
docker compose up -d --build
```

or use the published image:

```bash
docker compose pull
docker compose up -d
```

A local `--build` is tagged with the registry name (`ghcr.io/signet-ai/signet:<tag>`). A later `docker compose pull` replaces it with the published image.

On every start, the container entrypoint does the following before it runs the daemon:

1. If `/data/agents/agent.yaml` does not exist, it writes one that contains only `auth.mode: team`. An existing `agent.yaml` is not changed.
2. On a fresh volume, it writes `workspace-layout.json` (layout version 2) and creates an empty `data/signet.db`.
3. It copies the bundled `scripts/` and `skills/` templates into the workspace if those directories are missing.

A volume from an older image (`memory/memories.db`, `.daemon/`) is upgraded in place to the current layout when the daemon starts.

## Check health

```bash
docker compose ps
docker compose logs -f signet
curl -fsSk https://localhost/health/ready
```

With the default `SIGNET_DOMAIN=localhost`, Caddy serves HTTPS with its own local certificate authority and redirects HTTP to HTTPS. Use `-k` for `localhost`, or trust Caddy's root certificate. `curl -fsS http://localhost/health` follows no redirect and prints nothing. A real public domain gets a publicly trusted certificate.

- `/health`, `/health/live`, and `/health/ready` need no credential in any auth mode.
- `/health` always answers HTTP 200. Read its `status` field: `healthy`, `degraded`, or `shutting_down`.
- `/health/ready` answers HTTP 503 with a `reasons` list until the daemon is ready.
- The container health check runs `bun /app/deploy/docker/scripts/healthcheck.mjs` every 30 seconds (5-second timeout, 5 retries, 25-second start period). It fails until the daemon has created its auth secret, then calls `/health`. A healthy container means the daemon answers; it does not mean it is ready.

To investigate a daemon that is up but not ready, see [Diagnostics](/diagnostics/).

## Claim the organization

A fresh volume starts an unclaimed `team` daemon. Claim it as an [organization](/organization/) so each person gets an account and can connect harnesses:

1. Let the daemon trust Caddy's forwarded headers. The stack does not configure this, and without it the daemon sees `http://` requests and refuses browser sign-in from your `https://` origin with `403 org_policy` ([#2402](https://github.com/Signet-AI/signetai/issues/2402)). Find the Compose network's subnet with `docker network inspect signet_default --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'`, add it to the workspace `agent.yaml` (`/data/agents/agent.yaml` in the volume), and restart the `signet` service:

   ```yaml
   auth:
     mode: team
     trustedProxies:
       - 172.18.0.0/16   # your Compose network's subnet
   ```

2. Read the one-time setup token from the container. Keep it private:

   ```bash
   docker compose exec signet cat /data/agents/runtime/setup-token
   ```

3. Open `https://<SIGNET_DOMAIN>/auth/setup`, enter the token, and create the first administrator. See [Claim the organization](/organization/setup/#claim-the-organization).
4. Set the organization's public URL to `https://<SIGNET_DOMAIN>` before you set up SSO, email, or invitations. Send `PATCH /api/org/settings` with `{ "publicUrl": "https://<SIGNET_DOMAIN>" }` as an administrator.
5. Invite people as described in [Manage people](/organization/people/).

Restarting the container before you claim replaces the token.

## First admin credential

This applies only if you keep the daemon unclaimed, in legacy [Teams](/teams/) mode. After a claim, these tokens stop working with `401 legacy_token`.

In `team` mode, every request except the health probes, `/api/mode`, the sign-in endpoints, and the dashboard's static files needs a credential. Mint the first admin token inside the running container:

```bash
docker compose exec signet \
  bun /app/deploy/docker/scripts/create-token.mjs --role admin --sub bootstrap
```

| Flag       | Default                              | Meaning                                                      |
| ---------- | ------------------------------------ | ------------------------------------------------------------ |
| `--role`   | `admin`                              | `admin`, `operator`, `agent`, or `readonly`.                  |
| `--sub`    | `docker:<role>`                      | Subject recorded in the token.                               |
| `--ttl`    | `604800`                             | Lifetime in seconds (7 days). Must be a positive integer.    |
| `--secret` | `/data/agents/runtime/auth-secret`   | Auth secret path. The default follows the workspace layout.  |

- The script signs the token locally with the daemon's 32-byte auth secret. Start the daemon once first so the secret exists.
- The token is printed to stdout. The role, subject, and expiry go to stderr.
- The token has an empty scope and expires after `--ttl` seconds.

Use the token as a bearer credential:

```bash
curl -fsS -H "Authorization: Bearer $SIGNET_API_KEY" https://signet.example.com/api/status
```

To use the dashboard, first add Caddy's network to `auth.trustedProxies` as in [Claim the organization](#claim-the-organization), step 1. Then open your domain, choose **Use an API key instead**, and paste the token. The dashboard exchanges it for a session token.

Then create one named API key per client and stop using the bootstrap token. See [Teams](/teams/#4-create-a-key-for-each-person-and-device) and [Authentication](/auth/).

## Configure the environment

Set these values in `deploy/docker/.env`. Do not commit a populated `.env`.

| Key                       | Default in `.env.example` | Meaning                                                                                                   |
| ------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------- |
| `SIGNET_DOMAIN`           | `localhost`               | Site address Caddy serves. A real domain gets automatic public TLS.                                       |
| `SIGNET_IMAGE_TAG`        | `latest`                  | Tag of `ghcr.io/signet-ai/signet` to run.                                                                 |
| `SIGNET_HTTP_PORT`        | `80`                      | Host port for Caddy's HTTP listener.                                                                      |
| `SIGNET_HTTPS_PORT`       | `443`                     | Host port for Caddy's HTTPS listener.                                                                     |
| `OPENAI_API_KEY`          | empty                     | Passed to the daemon environment.                                                                         |
| `OPENROUTER_API_KEY`      | empty                     | Passed to the daemon environment.                                                                         |
| `SIGNET_CODEX_HOME`       | empty                     | Host Codex config directory. Used only with the `compose.codex.yml` overlay.                              |
| `SIGNET_TELEMETRY_OPTOUT` | not listed                | Passed to the daemon by `compose.yml`. Set to `1` to turn telemetry off. See [Telemetry](/analytics/).    |

Published image tags:

- `vX.Y.Z` (and `vX.Y.Z-next.N` for prereleases) for every release.
- `latest`, `X.Y`, and `X` follow the newest stable release.
- `next` follows the newest release on either channel.

Pin `SIGNET_IMAGE_TAG` to a `vX.Y.Z` tag when you want upgrades to happen only when you change it. Images are built for `linux/amd64` and `linux/arm64`.

### Codex executor overlay

To route inference targets to `executor: codex`, point `SIGNET_CODEX_HOME` at a logged-in Codex config directory and add the overlay:

```bash
docker compose -f compose.yml -f compose.codex.yml up -d
```

The overlay mounts that directory read-only at `/root/.codex` and sets `CODEX_HOME`. The image includes the Codex CLI. See [Inference routing](/configuration/inference-routing/).

## Back up and upgrade

Back up the workspace volume before an upgrade. Stop the daemon first so the SQLite files are consistent. The archive holds the database and `runtime/auth-secret`, so write it to a private directory and keep it owner-only. `mktemp` creates the file as you, readable only by you, and the old archive is replaced only after the new one is written:

```bash
docker compose stop signet
tmp=$(mktemp signet-backup.XXXXXX) &&
  docker run --rm -v signet_signet_data:/data:ro alpine tar czf - -C /data . > "$tmp" &&
  mv "$tmp" signet-backup.tgz || { rm -f "$tmp"; false; }
docker compose start signet
```

If the backup command fails, it removes the partial file and exits nonzero. Fix the cause before you upgrade.

Upgrade with the published image:

```bash
docker compose pull
docker compose up -d
```

Upgrade a source build:

```bash
git pull
docker compose up -d --build
```

After the restart, check `/health/ready` and the `version` field in `/health`. Follow the release checks in [Upgrading](/upgrading/). Do not remove the volume to get past a migration error; restore the backup instead.

## Run the daemon without Docker

There is no `signet daemon install` command. `signet daemon start` hands the daemon to the operating system's service manager when it can:

- **macOS**: writes a per-workspace LaunchAgent, `~/Library/LaunchAgents/ai.signet.daemon.<hash>.plist`, with `RunAtLoad` and `KeepAlive`, and loads it with `launchctl`. launchd restarts the daemon if it exits and starts it at login. `signet daemon stop` unloads the job but leaves the plist in place, so launchd starts the daemon again at the next login. When the job is loaded but the daemon does not answer its health check, `signet daemon stop` prints that the agent will not respawn until `signet daemon start`; the next login still starts it ([#2382](https://github.com/Signet-AI/signetai/issues/2382)). Startup stderr goes to `~/Library/Logs/Signet/ai.signet.daemon.<hash>.startup.log`.
- **Linux**: runs the daemon as a transient systemd user unit named `signet-daemon-<pid>` through `systemd-run --user --collect`. The unit has no restart policy and is not started at boot. If `systemd-run` fails, the CLI starts a detached process instead. Startup stderr goes to `runtime/logs/startup.log` in the workspace.
- **Other platforms**: the CLI starts a detached process.

```bash
signet daemon start
signet daemon stop
signet daemon restart
signet daemon status --json
```

To start Signet at boot on Linux or under another supervisor, configure it to run one daemon per workspace, set `SIGNET_PATH`, `SIGNET_BIND`, and `SIGNET_PORT` explicitly, and check `/health/live` and `/health/ready` after each restart. Do not make `signet daemon start` the supervised command: it hands the daemon off or detaches it, so the supervisor cannot track the process, and it always uses port 3850. Signet has no documented foreground daemon command outside the Docker image, so the container is the supported way to run a supervised daemon today. In the Compose stack, keep `SIGNET_PORT` at 3850: the bundled Caddyfile proxies to `signet:3850`, so change that upstream too if you change the port. See [Daemon](/daemon/) and [Environment variables](/configuration/environment/).

## Security checklist

- The daemon binds `127.0.0.1` by default. `network.mode: tailscale` and an explicit non-loopback `SIGNET_BIND` take effect only with `auth.mode: team`; other modes stay on loopback. Use either only on a trusted network.
- Keep `auth.mode: team` for shared, proxied, or public deployments. `hybrid` trusts uncredentialed loopback requests and is not a boundary for a reverse proxy.
- Do not publish port 3850 from the Compose stack. Caddy is the entry point.
- Claim the daemon as an organization so each person and device has its own revocable credential. Revoke credentials when a person or client leaves.
- Keep the workspace volume private and backed up. It contains the database and `runtime/auth-secret`.
- Keep tokens, passwords, and provider keys out of source control, issue trackers, and screenshots.

Related: [Daemon](/daemon/), [Authentication](/auth/), [Diagnostics](/diagnostics/), [Upgrading](/upgrading/).
