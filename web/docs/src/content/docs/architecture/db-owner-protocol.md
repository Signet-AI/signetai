---
title: "DB owner protocol"
description: "How the daemon talks to the process that owns the workspace database: jobs, limits, wire messages, failure, and migration startup."
---

The daemon sends database work as jobs to one child process, the DB owner, which holds the workspace file lock, opens the database through the Rust core binding, and runs each job. If the owner is down, the job fails; nothing runs it somewhere else. The move to the owner is not complete: the daemon still has a transitional parent connection, and code that uses it runs SQLite on the daemon's own thread (see [Ownership and epochs](#ownership-and-epochs)).

The code lives in `platform/daemon/src/db/owner/`:

- `protocol.ts`: job, request, command, and event types, and the admission limits;
- `client.ts`: `DbOwnerClient`, the supervisor the daemon uses;
- `db-owner-worker.ts`: the owner process;
- `line-buffer.ts`: message framing.

`protocol.ts` is the authority for every type named on this page.

## Ownership and epochs

The owner holds the workspace file lock and advances a durable owner epoch when it starts. Writes check that epoch inside their transaction, so a stale owner cannot commit after a replacement takes over. The daemon process still has a transitional writer connection of its own. It joins the current owner's epoch instead of taking a second lock, cannot write while the owner is unavailable, and rejoins after a replacement. That parent writer is debt, not a fallback. Offline CLI maintenance takes the same file lock and never races a live daemon. See `docs/rust-core-sqlite-boundary.md` in the repository for the reasoning.

## Jobs

A job (`DbOwnerJob`) carries:

| Field | Meaning |
|---|---|
| `id`, `operation` | Job identifier and a label used in logs and telemetry. |
| `lane` | `read`, `write`, `maintenance`, or `verify`. |
| `workloadClass` | `foreground` or `maintenance`. Each class has its own queue. |
| `enqueuedAt`, `deadlineAt` | Unix milliseconds. The deadline is absolute, so queue wait and execution share one budget, except for the large-message admission wait described under [Cancellation and failure](#cancellation-and-failure). |
| `estimatedWorkUnits` | Admission and telemetry metadata. It never extends the deadline. |
| `cancellation` | `pending`, `requested`, or `started`. |
| `request` | What to run. |
| `writePrincipal` | Optional. The principal a write is attributed to. |

Requests come in two kinds. Generic SQL requests are `query` (one statement returning `all`, `get`, or `run`), `transaction` (up to 128 statements, applied atomically), and `batch` (only `run` statements, rolled back together on failure). Most daemon work uses typed requests instead, such as `recall`, `vector_search`, `session_transcript_write`, `source_purge`, `dreaming_pass_finalize`, or `vacuum_conversion`. A typed request names one owner-side operation, so its SQL lives in an owner module rather than in a route. `sleep` exists only for lifecycle tests.

Statement rules:

- A `run` statement is wrapped in `BEGIN IMMEDIATE` and `COMMIT` unless it sets `transactional: false`.
- In a `transaction` or `batch`, `requireChanges` fails the request and rolls it back when that statement changes no rows. A `batch` also takes a request-level `requireChanges` for every statement. A standalone `query` ignores the field.
- A read-only query on the `read` lane runs on a read-only connection inside the same owner process. There is no separate reader process.

## Limits and scheduling

| Limit | Value |
|---|---|
| Pending jobs per workload class | 64 |
| Estimated work units per job | 10,000 |
| Deadline, `read` and `write` lanes | 60 seconds |
| Deadline, `maintenance` and `verify` lanes | 15 minutes |
| Result size (`maxResultBytes`) | 1 MiB |
| Statements per transaction | 128 |

A full queue rejects a submission with `DB_OWNER_QUEUE_FULL`. The daemon's query, batch, and maintenance helpers wait for admission within the job's own deadline instead of failing at once. Callers that schedule their own backoff, such as migration integrity verification, pass `admission: "reject"`. A result over the size limit fails with `DB_OWNER_RESULT_TOO_LARGE`; page the query or select fewer columns.

Reads that can queue behind other work, such as the graph reads behind the Dreaming tools, use `DB_OWNER_READ_DEADLINE_MS` (15 seconds). The read itself is fast, but its deadline starts at enqueue.

The owner drains its queues one job at a time. Foreground jobs go first, and after a bounded foreground burst a maintenance job gets a turn. Nothing preempts synchronous work that is already running.

## Wire messages

Messages are newline-delimited JSON on the owner's stdin and stdout.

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

### Framing

A single frame is at most 64 MiB of UTF-8. A message longer than 4 Mi characters of serialized JSON is split into part frames, each prefixed with U+001E and followed by a U+001D end frame. The receiver reassembles up to 512 MiB per message. The daemon serializes large requests in its content compute worker thread and writes one part per event-loop turn. It admits multi-part requests first in first out within a 128 Mi-character budget, so concurrent large captures queue instead of failing. A sender refuses an oversized message before writing it, and the job fails with `DB_OWNER_FRAME_TOO_LARGE`. If the owner receives an oversized or broken message anyway, it fails the job named at its start with `DB_OWNER_FRAME_TOO_LARGE` or `DB_OWNER_FRAME_INVALID` and keeps serving. Malformed output from the owner is a protocol violation: the daemon retires that owner and starts a new one. Framing limits never raise the per-job result limit.

## Cancellation and failure

- Cancelling a queued job removes it from the client and from the owner's queue.
- A cancel that arrives while native SQLite work is running is best effort. The owner cannot read stdin until that call returns.
- When a deadline passes, the caller's handle is rejected at once and a cancel is sent. The supervisor keeps watching the job after the caller stops waiting. The exception is a large request waiting for multi-part admission: its timer stops while it waits and restarts with the full duration when it is admitted, so it can outlive its original deadline ([#2524](https://github.com/Signet-AI/signetai/issues/2524)).
- If a running job has not returned 1 second after its hard deadline, the supervisor fences that owner generation, sends SIGKILL, reaps it, and fails its dispatched jobs with `owner_retired`. It then starts and initializes one replacement. Jobs that were never dispatched can still run on the replacement within their original deadlines.
- If the owner exits, every pending handle is rejected with `DbOwnerDiedError` and health becomes `dead`. The next submission starts a new owner.

No dispatched job is replayed. An interrupted transaction rolls back; a write that committed just before the owner died can have an unknown outcome for its caller. When the owner is unavailable, HTTP routes return 503 with the error `code`, a `retryable` flag, and `Retry-After`, not a 500.

## Client surface

`DbOwnerClient` is the daemon's only interface to the owner:

- `start()` launches the process and waits for `ready`.
- `initialize(agentsDir?)` runs the initialization job, including migrations. Its success establishes database readiness.
- `submit(request, options)` returns the job envelope and a typed result handle.
- `awaitResult(handle, timeoutMs?)` waits for a result and cancels on the optional timeout.
- `cancel(jobId)` requests cancellation.
- `health()` reports state, PID, generation, queue counts per class, the active job, oldest pending ages, and the last error, without touching SQLite.
- `setWriteBlocked(blocked)` and `retireWrites()` send the matching commands.
- `close()` sends `shutdown`. Calling it again does nothing.

No callback ever receives a database handle, and the client exports no synchronous SQLite function.

## Migration startup

The daemon starts its HTTP server before the database is ready. While migrations run, `/health` and `/api/status` report `migrating`, `db: false`, and `dbOwner.migration` with the current version, name, phase, and completed operation count. That count is observed work, not a percentage. `/health` and `/health/ready` return 503 until startup finishes; `/health/live` and `/api/status` return 200. Application routes are unavailable during this time. See [Health and status](/api/health-status/) for the response shapes.

The owner sends `migration_progress` after completed database operations, at most once per 250 ms plus phase changes. While progress keeps increasing, the ordinary 60-second initialization budget is paused; it starts once migrations finish. Thirty seconds without new progress retires the owner with `DB_OWNER_MIGRATION_STALLED`, keeps the backup, and fails startup instead of retrying. A single native statement must therefore finish within 30 seconds; a longer backfill needs bounded steps that report progress between them.

The pre-migration backup is supervised the same way. During the `Pre-migration backup` phase, `completedOperations` is the number of bytes copied and made durable so far.

Each migration version commits atomically. Restart skips committed versions and repeats an interrupted one.

## FTS maintenance

`db/maintenance/maintenance.ts` owns full-text repair and backfill. Startup creates only the FTS schema and triggers. Backfill then runs as keyset-paginated chunks on the maintenance lane. Each chunk advances a `db_owner_maintenance_checkpoints` row in the same batch that inserts its rows, so an owner crash resumes from the checkpoint. A backfill call also has a wall-clock budget, a work-unit budget, and an `AbortSignal`. When a budget runs out, it returns `running` with the checkpoint for a later call.

The maintenance lane also feeds the queue-pressure gate. Scheduled Dreaming sweeps and autonomous maintenance check queue depth, oldest pending age, dead-job rate, and stale leases before starting, and defer under pressure. Manual Dreaming runs are not deferred.
