# Signet Docker deployment

This directory holds the first-party Docker Compose stack for self-hosted
Signet: one Signet daemon behind a Caddy reverse proxy. Only Caddy publishes
host ports.

| File | Purpose |
|---|---|
| `compose.yml` | The `signet` and `caddy` services and their volumes |
| `compose.codex.yml` | Optional overlay that mounts a logged-in Codex config directory for the Codex executor |
| `.env.example` | Domain, image tag, host ports, and optional provider keys |
| `Dockerfile` | Builds the `ghcr.io/signet-ai/signet` image from this checkout |
| `entrypoint.sh` | First-run workspace setup inside the container |
| `Caddyfile` | TLS and reverse proxy to `signet:3850` |
| `scripts/create-token.mjs` | Mints a legacy team-mode admin token |
| `scripts/healthcheck.mjs` | Container health check |

## Start

```bash
cd deploy/docker
cp .env.example .env
docker compose up -d --build
curl -sSk --fail-with-body https://localhost/health/ready
```

To use the published image instead of building, run `docker compose pull`
and then `docker compose up -d`. The workspace lives in the `signet_data`
volume, mounted at `/data/agents`.

[Self-Hosting](https://docs.signetai.sh/self-hosting/) covers the rest:
environment variables, image tags, claiming the organization, the first admin
credential, health checks, backup and upgrade, and the security checklist.

## Published image

Release CI publishes a multi-arch image (`linux/amd64`, `linux/arm64`) to
`ghcr.io/signet-ai/signet`. The package must stay public; after pushing, CI
checks that an anonymous pull of `latest` works.
