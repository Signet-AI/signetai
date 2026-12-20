# Telemetry

## Count populations separately

`install.ping` is sent by the npm installer before consent. `install.activated` comes from the daemon after opt-in. They measure different populations: report them side by side and never add them together.

Trap: every automated daemon boot with an opted-in config counts as an install. CI shows up as `daemon.started` with no matching `install.ping`. Workflows set `SIGNET_TELEMETRY_OPTOUT=1`, and the development daemon defaults `SIGNET_TELEMETRY_ENV=dev`.

Owner: `dist/signetai/scripts/install-native.js`, `platform/daemon/src/telemetry/usage/telemetry.ts`, `platform/daemon/src/dev-daemon.ts`.

## Turns and session ends are different events

`session.turn` is recorded when a session-end hook call carries no session boundary. Turn transcript uploads (`boundary: "turn"`) return before that branch and do not record it, so `session.turn` is not a count of every turn. `session.end` is recorded once per session (`hasSessionEndTelemetry` / `markSessionEndTelemetry`), whether the session ends by a boundary, a clear, or TTL eviction, and the collector attaches the session's token and cost totals from its usage events.

Owner: `platform/daemon/src/http/hooks/hooks.ts`, `platform/daemon/src/sessions/tracker.ts`, `platform/daemon/src/telemetry/usage/telemetry.ts`.

## Sent does not mean ingested

Delivery is best-effort and at least once. A successful HTTP response marks the claimed batch sent, but PostHog can drop individual invalid events and still return `200 OK`. A crash after PostHog accepts a batch but before the sent marker is written resends the batch once the ten-minute claim recovery window passes. The daemon and the CLI use the same claim scheme.

Owner: `platform/daemon/src/telemetry/usage/telemetry.ts`, `surfaces/cli/src/features/telemetry.ts`, `platform/core/crates/signet-core/src/migrations/v014_telemetry.rs`.
