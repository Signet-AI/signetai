---
title: "DB owner protocol"
description: "How the daemon talks to the process that owns the workspace database: jobs, limits, wire messages, failure, and migration startup."
---

The daemon sends database work as jobs to one child process, the DB owner. The owner holds the workspace file lock, opens the database through the Rust core binding, and runs each job. If the owner is down, the job fails; nothing runs it somewhere else.

The code lives in `platform/daemon/src/db/owner/`. `protocol.ts` there is the authority for every type named on this page.

## Ownership and epochs

The owner advances a durable epoch when it starts. Writes check that epoch inside their transaction, so a stale owner cannot commit after a replacement takes over.

The move to the owner is not complete. The daemon still has a transitional writer connection of its own, which joins the current owner's epoch and cannot write while the owner is unavailable. Do not add new uses of it. Offline CLI maintenance takes the same file lock and never races a live daemon. See `docs/rust-core-sqlite-boundary.md` in the repository for the reasoning.

## Jobs

A job (`DbOwnerJob`) carries:

| Field | Meaning |
|---|---|
| `id`, `operation` | Job identifier and a label used in logs and telemetry. |
| `lane` | `read`, `write`, `maintenance`, or `verify`. |
| `workloadClass` | `foreground` or `maintenance`. Each class has its own queue. |
| `enqueuedAt`, `deadlineAt` | Unix milliseconds. |
| `estimatedWorkUnits` | Admission and telemetry metadata. It never extends the deadline. |
| `cancellation` | `pending`, `requested`, or `started`. |
| `request` | What to run. |
| `writePrincipal` | Optional. The principal a write is attributed to. |

Requests come in two kinds. Generic SQL requests are `query` (one statement returning `all`, `get`, or `run`), `transaction` (several statements, applied atomically), and `batch` (only `run` statements, rolled back together on failure). Most daemon work uses typed requests instead, such as `recall` or `source_purge`. A typed request names one owner-side operation, so its SQL lives in an owner module rather than in a route.

Statement rules:

- A `run` statement gets its own transaction unless it sets `transactional: false`.
- In a `transaction` or `batch`, `requireChanges` fails the request and rolls it back when that statement changes no rows.
- A read-only query on the `read` lane runs on a read-only connection inside the same owner process.

## Limits and scheduling

| Limit | Value |
|---|---|
| Pending jobs per workload class | 64 |
| Estimated work units per job | 10,000 |
| Deadline, `read` and `write` lanes | 60 seconds |
| Deadline, `maintenance` and `verify` lanes | 15 minutes |
| Result size (`maxResultBytes`) | 1 MiB |
| Statements per transaction | 128 |

A full queue rejects a submission with `DB_OWNER_QUEUE_FULL`. The daemon's helpers wait for admission instead; callers that schedule their own backoff pass `admission: "reject"`. A result over the size limit fails with `DB_OWNER_RESULT_TOO_LARGE`; page the query or select fewer columns.

The owner runs one job at a time. Foreground jobs go first, with regular turns for maintenance. Nothing preempts synchronous work that is already running.

## Wire messages

Messages are newline-delimited JSON on the owner's stdin and stdout. Large messages are split into frames and reassembled by the receiver. One that is still too large fails its job with `DB_OWNER_FRAME_TOO_LARGE`.

The daemon sends:

| Command | Purpose |
|---|---|
| `submit` | Queue a job. |
| `cancel` | Cancel a job by ID. |
| `set_write_blocked` | Refuse write jobs with `DB_OWNER_WRITES_BLOCKED` while database integrity is unresolved. |
| `retire_writes` | Mark this owner's epoch stale after another owner took over; later writes fail with `STALE_EPOCH`. |
| `shutdown` | Close and exit. |

The owner sends:

| Event | Meaning |
|---|---|
| `ready` | The process started. This is transport readiness, not database readiness. |
| `started` | A job began executing. |
| `migration_progress` | Sequenced progress from a running migration. |
| `migrations_complete` | Migrations finished for the initialization job. |
| `result` | A job ended with outcome `completed`, `cancelled`, `timed_out`, or `failed`, plus a result or a serialized error. |
| `fatal` | Construction or protocol handling failed. |

`owner_died` is a fifth outcome that only the daemon can observe, because a dead owner cannot report it.

## Cancellation and failure

- Cancelling a queued job removes it from the queue. Cancelling a job inside a native SQLite call is best effort, because the owner cannot read stdin until that call returns.
- When a job's deadline expires, its caller is rejected and a cancel is sent.
- If a running job still does not return, the supervisor kills the owner, fails its dispatched jobs with `owner_retired`, and starts one replacement. Jobs that were never dispatched can still run on the replacement.
- If the owner exits, every pending job is rejected with `DbOwnerDiedError` and health becomes `dead`. The next submission starts a new owner.

No dispatched job is replayed. An interrupted transaction rolls back; a write that committed just before the owner died can have an unknown outcome for its caller. When the owner is unavailable, HTTP routes return 503 with the error `code`, a `retryable` flag, and `Retry-After`.

## Client surface

`DbOwnerClient` is the daemon's only interface to the owner:

- `start()` launches the process and waits for `ready`.
- `initialize(agentsDir?)` runs the initialization job, including migrations. Its success establishes database readiness.
- `submit(request, options)` returns the job envelope and a typed result handle.
- `awaitResult(handle, timeoutMs?)` waits for a result and cancels on the optional timeout.
- `cancel(jobId)` requests cancellation.
- `health()` reports the owner's state, queues, and last error without touching SQLite.
- `setWriteBlocked(blocked)` and `retireWrites()` send the matching commands.
- `close()` sends `shutdown`.

No callback ever receives a database handle, and the client exports no synchronous SQLite function.

## Migration startup

The daemon starts its HTTP server before the database is ready. While migrations run, `/health` and `/health/ready` return 503, `/health/live` and `/api/status` return 200, and application routes are unavailable. See [Health and status](/api/health-status/) for the progress fields.

The owner reports progress after completed database operations. Thirty seconds without progress retires the owner with `DB_OWNER_MIGRATION_STALLED`, keeps the pre-migration backup, and fails startup. A single statement in a migration must therefore finish within 30 seconds; split a longer backfill into steps that report progress between them.

Each migration version commits atomically. Restart skips committed versions and repeats an interrupted one.

## FTS maintenance

Startup creates only the full-text schema and triggers. Backfill then runs in chunks on the maintenance lane. Each chunk saves a checkpoint in the same batch that inserts its rows, so an owner crash resumes from there.

Scheduled Dreaming sweeps and autonomous maintenance defer while the queue is under pressure. Manual Dreaming runs do not.
