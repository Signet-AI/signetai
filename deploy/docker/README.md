# Signet Docker Deployment

This directory contains the first-party Docker setup for self-hosted Signet.

## Quick start

```bash
cd deploy/docker
cp .env.example .env

docker compose up -d --build
```

With the default `SIGNET_DOMAIN=localhost`, Caddy serves HTTPS with its own local certificate and redirects HTTP to HTTPS. Check health with:

```bash
curl -fsSk https://localhost/health
```

Then open `https://localhost/` and accept the local certificate, or trust Caddy's root certificate. A real domain in `SIGNET_DOMAIN` gets a publicly trusted certificate.

## Auth bootstrap (team mode default)

The entrypoint writes `auth.mode: team` to `agent.yaml` on first run.
To mint an initial admin token, run:

```bash
docker compose exec signet bun /app/deploy/docker/scripts/create-token.mjs --role admin --sub bootstrap
```

Store the returned token securely and use it as `Authorization: Bearer <token>`.

## Persistent data

All state is stored in the `signet_data` volume at `/data/agents` inside
container:

- `agent.yaml`
- `MEMORY.md`
- `workspace-layout.json`
- `data/signet.db`
- `runtime/auth-secret` and `runtime/logs/`

A volume created by an older image (`memory/memories.db`, `.daemon/`) is upgraded in place to this layout the first time the new image starts.

## Published image

Release tags publish the multi-arch image to GHCR:

```bash
docker pull ghcr.io/signet-ai/signet:latest
```

`latest` follows stable releases. `next` follows the newest development or
stable release, and each release is also tagged `vX.Y.Z` or
`vX.Y.Z-next.N`.

The package must remain public. Release CI verifies anonymous pulls after
pushing so package visibility regressions do not look green while users see
`unauthorized`.

## Upgrade flow

```bash
# optional backup (stop the daemon first; the archive holds the database and auth secret)
# docker compose stop signet
# mktemp creates an owner-only file; the old archive is replaced only after the new one is written
# tmp=$(mktemp signet-backup.XXXXXX) && docker run --rm -v signet_signet_data:/data:ro alpine tar czf - -C /data . > "$tmp" && mv "$tmp" signet-backup.tgz || { rm -f "$tmp"; false; }

# pull new image and restart
docker compose pull
docker compose up -d
```
