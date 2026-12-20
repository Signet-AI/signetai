# Repository tests

`tests/` holds cross-package tests that do not belong to a single workspace
package:

| Path | Contents |
|---|---|
| `tests/integration/` | Integration and regression tests that boot real daemons or read several packages |
| `tests/integration/org-mode/` | Organization-mode real-daemon acceptance; see its [README](integration/org-mode/README.md) |
| `tests/fixtures/` | Shared JSON fixtures, such as connector conformance cases |
| `tests/support/` | Helpers used by tests, including the guard that blocks the live daemon |

`bun run test` from the repository root builds the workspace and runs these
tests with the rest of the suite through `scripts/run-hermetic-tests.ts`. Run
one file the same way:

```bash
bun scripts/run-hermetic-tests.ts tests/integration/hook-lifecycle.test.ts
```

[CONTRIBUTING.md](../CONTRIBUTING.md) covers the test runner and the checks CI
runs.

## LLM prompt tests

`tests/integration/pipeline-llm.test.ts` sends extraction, decision, summary,
and contradiction-detection prompts to a local Ollama model (`qwen3:4b` at
`http://localhost:11434`) and checks that the output parses and passes
validation. The prompts are copies kept in the test file; the test does not
import the daemon's current prompts, so a passing run says nothing about
production prompts.

```bash
ollama pull qwen3:4b
bun test ./tests/integration/pipeline-llm.test.ts
```

- Each prompt runs three times; at least two runs must succeed.
- If Ollama or the model is unavailable, the LLM tests return early and pass,
  so the file is safe to include in the default suite.
- Requests use Ollama's `format: "json"` and `think: false`. Response times
  are logged.
- The schema-compliance tests at the end of the file run without a model.
- `tests/integration/fixtures/transcripts.ts` holds the sample transcripts.

## Issue reproductions

Issue-specific reproductions live under `tests/integration/repros/`. The #1059
sustained-ingestion reproduction:

```bash
bun test ./tests/integration/repros/1059/repro-1059-eval.test.ts
bun run ./tests/integration/repros/1059/repro-1059-harness.ts
```

## Phase D stability acceptance (#1543)

`tests/integration/acceptance/` boots the daemon from source against a
generated, production-shaped database and judges its stability:

- An event-loop probe (`loop-probe.ts`) is preloaded into the daemon process
  and samples the per-second maximum event-loop delay.
- The embedding provider refuses connections while a synthetic source root
  keeps source sync busy, the trigger shape from #1671.
- Pollers hit `/health/live` every 250 ms, `/api/status` every 2 s, and
  `/api/diagnostics` every 5 s while a write load goes through the normal
  remember path.
- It passes with no event-loop block of 2000 ms or more, `/health/live` p95
  under 500 ms, and `/api/status` p95 under 1000 ms.

The harness reports; it does not fix. A failure on current main is a baseline,
not a harness bug.

```bash
bun tests/integration/acceptance/run.ts --scale full          # full deployment profile
bun tests/integration/acceptance/run.ts --scale smoke         # smaller database, 90-second run
bun tests/integration/acceptance/run.ts --scale smoke --keep  # keep the workspace for inspection
```

It prints a summary on stderr and writes `phase-d-acceptance-<scale>.json` with
per-metric percentiles, failures, probe samples, and the daemon log path.
`.github/workflows/phase-d-acceptance.yml` runs the smoke scale on pull
requests and pushes to main, and the full scale on a nightly schedule.

## Boot wedge safety gate

`tests/integration/boot-wedge/run.ts` starts the source daemon in a fresh
isolated workspace, waits for `/health/live`, then samples liveness and Linux
`/proc` CPU use for 30 seconds. It fails if startup takes more than 60 seconds,
any liveness request fails or takes more than 2 seconds, fewer than five CPU
samples are collected, or the daemon process tree reaches 95% of one CPU while
idle.

```bash
bun tests/integration/boot-wedge/run.ts
bun tests/integration/boot-wedge/run.ts --out /path/to/artifacts
```

`.github/workflows/boot-wedge.yml` runs it on daemon and core changes and
uploads `boot-wedge.json` even when the gate fails.
