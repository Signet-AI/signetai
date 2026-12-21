# Integration and packaging traps

## Older OpenClaw fires two prompt hooks per turn

Older OpenClaw fires both `before_prompt_build` and `before_agent_start` on the same turn. The memory adapter keeps a generation counter per hook (`bpbGen`, `basGen`): `before_agent_start` skips session start when a newer `before_prompt_build` generation already covered the turn, then records that generation as consumed.

Trap: a `Set` of seen turns looks equivalent but leaves a stale flag when `before_agent_start` misses a turn.

Owner: `integrations/openclaw/memory-adapter/src/index.ts`.

## macOS Gatekeeper is checked after notarization

Electron-builder's pre-notarization Gatekeeper assessment stays disabled (`gatekeeperAssess: false`). The release verifier checks the signed bundle with `codesign`, validates the stapled ticket with `xcrun stapler`, and runs a quarantined copy through `spctl` before upload. That post-notarization check is the authoritative one.

Owner: `surfaces/desktop/scripts/verify-macos-release.mjs`, `surfaces/desktop/package.json`.
