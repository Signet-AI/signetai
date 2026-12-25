---
title: "Telemetry"
description: "What anonymous usage data Signet collects, how consent works, how to turn it off, and where events go."
---

Signet telemetry is anonymous usage data: install and version counts, platform, feature and harness use, token and cost totals per provider, and crash reports. Daemon and CLI telemetry is off until you turn it on. The npm installer sends one install count before you are asked; see [Opt out](#opt-out).

## Consent

Consent is stored in `agent.yaml` at `memory.pipelineV2.telemetryEnabled`:

| Value     | Meaning                                    |
| --------- | ------------------------------------------ |
| `true`    | On. The only value that enables collection. |
| `false`   | Declined.                                  |
| missing   | Not answered yet. Treated as off.          |

Signet asks once in these places:

- interactive `signet setup`;
- a successful `signet update install` in a terminal;
- the dashboard.

The CLI prompts default to **No**. The dashboard asks you to choose **Share usage data** or **Don't share**.

Non-interactive runs never ask and never write a choice. A workspace that already has a value is not asked again.

Show or change consent:

```bash
signet telemetry        # on, off, or not yet answered (off)
signet telemetry on
signet telemetry off
```

**Settings → Advanced** in the dashboard shows and changes the same value. The daemon applies a change to `agent.yaml` without a restart.

## Opt out

`signet telemetry off` writes `telemetryEnabled: false`. The daemon then stops collecting and sending events. Events already recorded can remain in the workspace database and the [audit log](#audit-log).

`SIGNET_TELEMETRY_OPTOUT=1` (or `true`) turns telemetry off for one process regardless of `agent.yaml`:

- it disables the daemon collector, CLI command events, and consent prompts;
- it skips the npm installer's install count;
- `signet daemon start` passes it on to the daemon it starts. Stop a running daemon first, or use `signet telemetry off`.

```bash
SIGNET_TELEMETRY_OPTOUT=1 npm install -g signetai
SIGNET_TELEMETRY_OPTOUT=1 signet daemon start
```

Set it in CI and other automated environments. The Docker Compose file passes it through from `.env`; see [Self-Hosting](/self-hosting/#configure-the-environment). Other telemetry environment variables are listed in [Environment variables](/configuration/environment/).

## Where events go

- **PostHog**, US region (`https://us.i.posthog.com`). The key shipped with Signet is a public ingest key. PostHog sees the IP address requests come from.
- **The workspace database**, table `telemetry_events`.
- **A local audit log**, described in [Audit log](#audit-log).

Daemon and CLI events carry a random install ID created on first use and stored in the workspace database. Each install count from the npm installer uses a new random ID.

Delivery is best effort. Events that cannot be sent stay queued in the workspace database and are retried. If the CLI prints `Signet CLI telemetry unavailable; command continues.`, the command itself still runs normally.

## Configuration

These keys live under `memory.pipelineV2` in `agent.yaml`. Restart the daemon after you change a `telemetry.*` key.

| Key                               | Default                    | Range or values                                                        | Meaning                                                                                          |
| --------------------------------- | -------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `telemetryEnabled`                | missing (off)              | `true`, `false`                                                        | Consent. See [Consent](#consent).                                                                |
| `telemetry.posthogHost`           | `https://us.i.posthog.com` | URL or `""`                                                            | Delivery host. `""` keeps events local only.                                                     |
| `telemetry.posthogApiKey`         | shipped public key         | string or `""`                                                         | Ingest key. `""` keeps events local only.                                                        |
| `telemetry.flushIntervalMs`       | `60000`                    | 5,000–600,000                                                          | Time between daemon flushes.                                                                     |
| `telemetry.flushBatchSize`        | `50`                       | 1–500                                                                  | Events per delivery request.                                                                     |
| `telemetry.retentionDays`         | `90`                       | 1–365                                                                  | Days to keep delivered events in `telemetry_events`. Undelivered events are not pruned by age. |
| `telemetry.deploymentRole`        | `unknown`                  | `personal`, `service`, `automation`, `development`, `ci`, `unknown`    | Tag sent with every event.                                                                       |
| `telemetry.installChannel`        | `unknown`                  | `desktop`, `package-manager`, `source`, `container`, `unknown`         | Tag sent with every event.                                                                       |
| `telemetry.memorySearchQaEnabled` | `false`                    | `true`, `false`                                                        | Local recall QA ledger. Stores query text and result snapshots on this machine. Never sent.      |

[Environment variables](/configuration/environment/#telemetry) can override `deploymentRole` and `installChannel`.

Embedding cost estimates use `embedding.costRates`, in USD per million input tokens. See [Workspace and identity](/configuration/workspace-identity/).

## Audit log

After you opt in, every daemon and CLI event is also appended, one JSON object per line, to:

```text
<workspace>/runtime/telemetry/events.jsonl
```

Read this file to see what Signet recorded. The npm install count is not in it, and old entries are rotated out. Review it before you attach it to a public issue.

`GET /api/telemetry/health` and the dashboard show delivery state without event contents. The other local endpoints are in [Analytics and logs API](/api/telemetry-logs/).

## What is never collected

Normal usage events never include:

- Memory content, recall query text, prompts, and responses.
- Command arguments. The CLI sends only the top-level command name.
- Raw agent names. Inference events carry a hash of the agent ID salted with the install ID.
- Raw session keys. Session events carry a hash of the session key.
- Credentials as event properties.

Crash reports (`error.occurred`) are different. They contain the error type, message, stack, and uptime. The message and stack can include local paths and other text from the error. Resource and runtime-pressure data is sent as coarse buckets, not raw values.

## Events

Sent before consent, by the npm installer:

- `install.ping`: version, platform, deployment role, and `installChannel: package-manager`. Skipped with `SIGNET_TELEMETRY_OPTOUT=1`.

Sent by the daemon after opt-in:

- `install.activated`: first collector start for this install, with version and platform.
- `config.snapshot`: sent once with `install.activated`. Whether graph, reranker, autonomous maintenance, and semantic contradiction checks are on; embedding provider and model; inference mode (`local`, `remote`, or `unknown`); and configured harness names.
- `first.remember`, `first.recall`: the first successful remember and recall, once per install.
- `daemon.started`: daemon boot.
- `daemon.previous_exit`: how the previous run ended (`clean`, `error`, or `unrecorded`).
- `daemon.heartbeat`: every 5 minutes. Version, platform, uptime, memory count, active connectors, pipeline mode, extraction and embedding providers, and bucketed resource and queue pressure.
- `telemetry.health`: delivery state.
- `version.observed`, `version.upgraded`: version changes.
- `session.start`, `session.turn`, `session.end`: harness and hashed session key; `session.end` adds token and cost totals.
- `llm.generate`: provider, model, latency, success, tokens, and cost.
- `pipeline.embedding`: embedding provider, tokens, and cost.
- `pipeline.error`: failure stage and code.
- `pipeline.operation`: one summary per logical pipeline operation.
- `dreaming.pass`: outcome, provider, tokens, cost, and cache counts for each Dreaming pass.
- `recall.attempted`, `recall.outcome`, `recall.performed`: recall surface, result counts, latency, and delivery outcome.
- `source.lifecycle`: source connect, index, readiness, and freshness milestones, with a hashed source key and bucketed values.
- `inference.route`, `inference.execute`, `inference.stream`, `inference.fallback`: routing decisions and outcomes.
- `error.occurred`: crashes, unhandled rejections, event-loop stalls, and source telemetry write failures.

Sent by the CLI after opt-in:

- `command.invoked`: the top-level command name. `hook`, `setup`, and `migration` commands are not recorded.

## Marketing site

The marketing site uses PostHog only on `signetai.sh` and `www.signetai.sh`, in its production build. Automatic capture, session recording, heatmaps, and surveys are off. Its events are:

- `marketing.page_view`: page path and category.
- `marketing.cta_clicked`
- `marketing.harness_selected`
- `marketing.install_surface_opened`
- `marketing.command_copied`
- `marketing.guide_opened`
- `marketing.docs_search_state`: search state, result-count bucket, and query-length bucket. Never query text.
- `marketing.outbound_clicked`: a destination category (`github`, `discord`, `npm`, `social`, `docs`, or `external`), not the URL.

The documentation site does not load PostHog.

Related: [Diagnostics](/diagnostics/), [Analytics and logs API](/api/telemetry-logs/), [Configuration](/configuration/).
