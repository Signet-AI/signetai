---
title: "Benchmarks"
description: "Run Signet's MemoryBench benchmarks, choose a profile and models, and read the reports."
---

Signet's memory benchmarks run through MemoryBench, the harness in
`memorybench/`. MemoryBench owns the datasets, checkpoints, answer generation,
judging, retrieval metrics, and reports. Signet is one MemoryBench provider
among several.

`memorybench/` is a root workspace because it is a development harness, not a
Signet runtime package. Runtime code stays under `platform/`, human surfaces
under `surfaces/`, integrations under `integrations/`, and reusable libraries
under `libs/`.

This page covers the repo wrapper (`bun run bench`), which starts an isolated
Signet daemon and runs MemoryBench against it, and the standalone MemoryBench
CLI for other providers.

## Results ledger

Signet does not publish a headline benchmark score on this page. Tracked runs
are recorded in the run ledger,
[`.agents/skills/benchmarking/results/ledger.jsonl`](https://github.com/Signet-AI/signetai/blob/main/.agents/skills/benchmarking/results/ledger.jsonl).
Each row records the run id, commit, benchmark, provider, question count,
correct count, Hit@K, MRR, answering and judge models, the Dreaming model and
executor, Dreaming pass count and token use, and a note on what changed. Every
row so far is a LongMemEval sample run with the `signet-dreaming` provider. A
sample run is not a full-benchmark score.

## Before you run

- Use the Bun version pinned in the root `package.json` `packageManager`
  field. The wrapper refuses to run under another Bun version. If a different
  `bun` shadows it under `bun run`, call `bun scripts/bench-memory.ts` with the
  pinned Bun instead of `bun run bench`.
- The isolated daemon needs a model credential. By default it calls Z.ai's GLM
  Coding Plan endpoint, so set `ZAI_API_KEY` (or `SIGNET_BENCH_DREAMING_API_KEY`).
  The default answering and judge models are also GLM, which read `ZAI_API_KEY`.
  See [Models](#models) for other providers and local servers.
- The wrapper reads `memorybench/.env` before it starts. Values already in the
  environment win. The file is ignored by Git.
- The wrapper checks for a credential before it creates anything.

## Run a benchmark

```bash
bun run bench
```

This command:

1. Builds the workspace with `bun run build`, then builds the dashboard.
2. Creates a temporary root (`signet-memorybench-*` in the system temp
   directory) with its own `HOME` and Signet workspace.
3. Runs `signet setup --non-interactive` into that workspace and starts its
   daemon on `127.0.0.1` at a free port. See
   [Benchmark workspace](#benchmark-workspace).
4. Runs MemoryBench against LongMemEval with the `dreaming` profile.
5. Stops the daemon and deletes the temporary root.

Before it runs, the wrapper prints the run id, the workspace path, the daemon
URL, a `Run plan:` JSON line, the setup command of a new workspace, and the
exact MemoryBench command. The plan holds the profile, the model and endpoint of
each role, embeddings, Dreaming policies, and the question selection. For a
reused workspace, it lists every model Dreaming may use. The question count is
`null` when the dataset has not been downloaded yet; it is only resolved from
LongMemEval or `dreaming-scenarios` data already on disk. The daemon serves
its dashboard at that URL while the run is active.

The default run samples one question per LongMemEval question type, so it is
small enough to run while iterating. MemoryBench reports scores per question
type in `report.json`.

Preview the commands without building, starting a daemon, or calling a model:

```bash
bun run bench -- --dry-run
```

### Choose questions

```bash
bun run bench -- --full                      # every question
bun run bench -- --limit 20                  # first 20 questions
bun run bench -- --sample 3                  # 3 questions per question type
bun run bench -- --sample 3 --sample-type random
bun run bench -- --type temporal-reasoning --limit 20
bun run bench -- --question-id 32260d93 --question-id 54026fce
bun run bench -- --question-ids-file config/autoresearch/longmemeval-canary-12.txt
```

- `--sample N` takes N questions from each question type, in dataset order
  unless `--sample-type random` is set. When both `--sample` and `--limit` are
  given, `--sample` wins.
- `--limit` and `--sample` select questions, not sessions. Each LongMemEval
  question has its own haystack, so a few questions can still ingest many
  sessions.
- `--type` (also `-t` or `--types`) is repeatable and accepts comma-separated
  types. LongMemEval types are `single-session-user`,
  `single-session-assistant`, `single-session-preference`, `multi-session`,
  `temporal-reasoning`, and `knowledge-update`.
- `--question-id` (`-q`) is repeatable and accepts comma-separated ids.
  `--question-ids-file` reads one id per line and ignores blank lines and `#`
  comments. Use a file for fixed canaries so reruns test the same questions.
  MemoryBench runs in `memorybench/`, so give the path relative to that
  directory or as an absolute path.

`--full`, `--limit`, `--sample`, `--question-id`, and `--question-ids-file`
replace the default one-per-type sample. `--type` and `--sample-type` alone do
not: `--type` limits that sample to the given types and `--sample-type` changes
how it is drawn. Add `--full` to run every question of the selected types.

### Wrapper flags

The wrapper handles these flags itself. It passes every other argument to
MemoryBench.

| Flag | Effect |
|------|--------|
| `--dry-run` | Print the run plan and the setup and MemoryBench commands, then exit. Skips the build, daemon, and OpenRouter snapshots, and creates no workspace. |
| `--local-only` | For `run` and `ingest`: refuse a run that is configured to call anything off this machine. It checks the configured destinations, not what a local server then does with a request, such as redirecting it. Every model, including every inference target of a reused workspace, must have a loopback endpoint (for Dreaming, through `openai-compatible`, `ollama`, or `llama-cpp`), the embedding provider must be `native`, `none`, or on a loopback endpoint, and unless it is `none`, a configured `base_url` or `OLLAMA_HOST` must be loopback too, because `native` falls back to them (an `OLLAMA_HOST` that is not a URL is ignored, as the daemon does), the MemoryBench provider must be one of Signet's own (any profile), and no OpenRouter price snapshot may be needed. Daemon telemetry is turned off. Dataset and embedding model downloads are not blocked. The check reads `agent.yaml`: a reused workspace whose vector index was built with a remote provider still uses that provider until the index is rebuilt. |
| `--full` | Run every question instead of the default sample. |
| `--profile <name>` | `dreaming` (default), `rules`, or `supermemory-parity`. See [Profiles](#profiles). |
| `--no-build` | Skip `bun run build`. The dashboard is still built if `surfaces/dashboard/build/index.html` is missing. |
| `--keep-workspace` | Keep the temporary root after the run. |
| `--workspace <path>` | Use this root instead of a temporary one and keep it. If it already holds a set-up workspace, setup is skipped. |
| `--port <n>` | Daemon port instead of a free one. |
| `--resume` | Do not add `--force`, so an existing checkpoint is continued. |
| `--reset` | Add `--force` (the default) even when `SIGNET_BENCH_RESUME=1`. A continuation (see below) never gets `--force` added; pass `--force` yourself to restart it. |
| `--ingest-openrouter` | For `bench:ingest` only: route harness-side extraction through OpenRouter. See [Split ingest and evaluation](#split-ingest-and-evaluation). |

A first argument of `run`, `compare`, `ingest`, `search`, `test`, `status`,
`list-questions`, `show-failures`, `serve`, or `help` selects that MemoryBench
command; otherwise the wrapper uses `run`. For `run` and `ingest` the wrapper
adds defaults unless you pass them: `-p` for the profile's provider, `-b
longmemeval`, `-r <run id>`, `--force`, and the default sample. For `run` it
also adds `-j` and `-m` (both `glm-5.3-flash` unless `SIGNET_BENCH_JUDGE` and
`SIGNET_BENCH_ANSWERING_MODEL` are set). The generated run id is
`signet-<profile>-<benchmark>-<UTC timestamp>`.

When `run` gets `-r` (or `-f` with `SIGNET_BENCH_RUN_ID` set) and no `-p` or
`-b`, the wrapper treats it as a continuation of that run: it adds no provider,
benchmark, `--force`, or sample, and reuses the checkpoint's judge and
answering model unless you set them.

## Profiles

```bash
bun run bench                                  # dreaming (default)
bun run bench -- --profile rules
bun run bench -- --profile supermemory-parity
```

| Profile | Provider | Ingest | Recall |
|---------|----------|--------|--------|
| `dreaming` | `signet-dreaming` | Captures each session as a transcript, then runs Dreaming until the backlog drains | Per-haystack agent |
| `rules` | `signet` | Harness-side LLM extraction, written with `POST /api/memory/remember` | Shared agent, per-question scope |
| `supermemory-parity` | `signet-supermemory-parity` | Raw session JSON, written with `POST /api/memory/remember` | Shared agent, per-question scope, limit 30 |

### `dreaming`

`dreaming` is the default and the profile to report. It follows the path a
user's memory takes:

- Each benchmark session is sent to
  [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end)
  with `reason: "session_shutdown"` and an inline transcript. A session-end
  without a boundary reason is treated as a turn and captures nothing
  ([#2014](https://github.com/Signet-AI/signetai/issues/2014)).
- Each haystack gets its own agent, `memorybench-<container tag>`, so one
  question's evidence cannot answer another question. The container tag is the
  question id plus the data-source run id. BEAM questions from one
  conversation share a container, and so an agent.
- After capture, the provider triggers incremental Dreaming passes through
  [`POST /api/dream/trigger`](/api/knowledge-ontology/#post-apidreamtrigger)
  and waits until every haystack agent's measured episodic backlog is zero,
  then waits for Dreaming's new memories to be embedded. See
  [Dreaming drain](#dreaming-drain).
- Recall goes through
  [`POST /api/memory/recall`](/api/memory/recall-search/#post-apimemoryrecall)
  for the haystack's agent, with `expand: true`.

The Dreaming model comes from `SIGNET_BENCH_DREAMING_MODEL` and runs through
the daemon's inference router, the same as in production.

### `rules`

`rules` uses the `signet` provider. During ingest the harness runs its own LLM
extraction on each session (`MEMORYBENCH_EXTRACTION_MODEL`, default `gpt-4o`)
and calls
[`POST /api/memory/remember`](/api/memory/write-lifecycle/#post-apimemoryremember)
with the extracted content, structured entities, aspects and attributes, hint
questions, source metadata, the question's scope, and the lossless transcript.
That is not the path a user's memory takes, so do not report `rules` numbers
as Signet results. It is kept as a structured-ingest baseline.

### `supermemory-parity`

`supermemory-parity` writes each session's raw JSON through
`/api/memory/remember`, recalls with a fixed limit of 30, and uses a
Supermemory-style answer prompt. It exists to check whether a gap against
Supermemory comes from Signet or from the adapter shape. It is a diagnostic,
not a reportable profile.

For comparison with other providers, the common search phase calls every
provider with `limit: 10` and `threshold: 0.3` (a benchmark protocol such as
BEAM sets its own Top-K). The in-repo `supermemory` provider passes that limit
through, but it asks Supermemory for summaries and chunks and uses its own
answer prompt, so its answer model sees more raw session text than a provider
that returns only memories. State the provider contract when you compare
numbers across providers.

## Benchmark workspace

`bun run bench` benchmarks a default Signet install. For every new workspace it:

1. Runs `signet setup --non-interactive` with the embedding provider pinned to
   `native`, the extraction provider set to `openai-compatible` with the
   benchmark model and endpoint, GraphIQ disabled, and `--remote-url` pointing
   at the benchmark port so setup does not start a daemon on the default port.
2. Adds an inference account named `memorybench` to the background target in
   `agent.yaml`, because a fresh non-interactive install cannot reach a remote
   model otherwise:
   - `account`: an API account whose credential is
     `SIGNET_BENCH_DREAMING_API_KEY`. The wrapper fills that variable from
     `ZAI_API_KEY` (or `OPENROUTER_API_KEY` for the `openrouter` family) when
     it is not set. For the `openai-codex` family it is a subscription account
     instead.
   - `privacy: restricted_remote`.
   - `executor`: the provider family (default `zai-coding-cn`) with no
     endpoint. With `SIGNET_BENCH_DREAMING_PROVIDER_FAMILY=openai-compatible`,
     the generic executor and the endpoint are kept, for example for a local
     model server.
3. Starts that workspace's daemon on the private port and runs MemoryBench
   against it.

Pipeline, graph, reranker, and Dreaming settings are whatever setup writes.
When a benchmark shows a better value, change the product default so the next
run measures it. Do not add bench-only configuration.

On every launch, including a reused workspace, the wrapper also writes:

- `memory.dreaming.maxConcurrentPasses`: `SIGNET_BENCH_DREAMING_CONCURRENCY`,
  default 6 (the product default is 2), and
  `memory.pipelineV2.worker.maxLlmConcurrency`: that value plus 2, capped at
  256, so the shared LLM limit does not hold passes back. A benchmark ingests its whole
  corpus at once and each haystack is its own agent.
- The optional Dreaming overrides in
  [Environment variables](#environment-variables): codemode, output tokens,
  pass timeout, thinking, OpenRouter routing, context window, and policies.
- `search.transcript_evidence_limit` from
  `SIGNET_BENCH_RECALL_TRANSCRIPT_EVIDENCE_LIMIT`. When that variable is unset,
  the wrapper removes the key so the daemon default applies.

### Dreaming drain

After ingest, the `dreaming` provider waits up to 60 seconds for every agent's
Dreaming worker to report running, then triggers a pass and polls
`GET /api/dream/status`. Whenever a pass slot is free and the backlog is not
zero, it triggers another incremental pass instead of waiting for every
running pass to finish. The run fails when:

- three failed passes per slot happen in a row,
- three completed passes per slot apply no mutations while the backlog is not
  drained,
- three triggers in a row start no new pass, or
- the backlog is not drained within `SIGNET_BENCH_DREAMING_WAIT_SECS` (default
  720).

Once the backlog is zero and no pass is running, the provider waits up to
`SIGNET_BENCH_EMBEDDING_WAIT_SECS` (default 1800) for the new memories to be
embedded, then searches.

## Isolation

Benchmarks must never read from or write to a user workspace. The wrapper sets
`HOME`, `SIGNET_PATH`, `SIGNET_PORT`, `SIGNET_HOST`, and `SIGNET_BIND` for the
setup command, the daemon, and MemoryBench, so all three use the temporary
root and a loopback port.

The `dreaming` profile captures and recalls each haystack under its own agent.
The `rules` and `supermemory-parity` profiles write under one agent
(`SIGNET_BENCH_AGENT_ID`, default `memorybench`) and project
(`SIGNET_BENCH_PROJECT`, default `memorybench`) and separate questions by
scope.

## Models

MemoryBench resolves the answering model (`-m`), the judge (`-j`), and
harness-side extraction (`MEMORYBENCH_EXTRACTION_MODEL`) through one client, so
each can use any supported model. The Dreaming model is separate: the daemon
calls it through its own inference router (`SIGNET_BENCH_DREAMING_*`).

| Model name | Provider | Credential |
|------------|----------|------------|
| `glm-5.3-flash` | Z.ai, thinking off, temperature 0, 1,000 output tokens | `ZAI_API_KEY`; `ZAI_BASE_URL` defaults to `https://open.bigmodel.cn/api/coding/paas/v4` |
| `glm-5.3-flash-thinking` | Z.ai, thinking on, no temperature, 16,000 output tokens | `ZAI_API_KEY` |
| Other `glm-*` | Z.ai, thinking off | `ZAI_API_KEY` |
| Built-in OpenAI, Anthropic, and Google aliases (`gpt-4o`, `gpt-4.1-mini`, `sonnet-4.5`, `gemini-2.5-flash`, and others) | OpenAI, Anthropic, Google | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY` |
| `openrouter:<model id>` | OpenRouter, temperature 0, 1,000 output tokens unless set | `OPENROUTER_API_KEY`; `OPENROUTER_BASE_URL` defaults to `https://openrouter.ai/api/v1` |
| `local:<model id>` | OpenAI-compatible local server | `LOCAL_LLM_BASE_URL` (default `http://127.0.0.1:8000/v1`), `LOCAL_LLM_API_KEY` (default `local`) |
| Other `claude-*` | Anthropic | `ANTHROPIC_API_KEY` |
| Other `gemini-*` | Google | `GOOGLE_API_KEY` |
| Any other name | OpenAI API, or the server at `OPENAI_BASE_URL` | `OPENAI_API_KEY` |

Run `bun run src/index.ts help models` in `memorybench/` for the full alias
list. A missing credential fails the run with a message that names the
variable.

Numbers produced with different answering or judge models are not
like-for-like. Compare Signet against the `filesystem` and `rag` baselines run
with the same models.

### GLM

```bash
ZAI_API_KEY=... \
SIGNET_BENCH_ANSWERING_MODEL=glm-5.3-flash \
SIGNET_BENCH_JUDGE=glm-5.3-flash \
bun run bench -- --limit 20
```

These are also the wrapper defaults. Add
`MEMORYBENCH_EXTRACTION_MODEL=glm-5.3-flash` when the profile runs harness-side
extraction (`rules`).

### OpenRouter

Prefix a model id with `openrouter:` to answer or judge through OpenRouter,
for example `openrouter:openai/gpt-4o-2024-08-06`.

`MEMORYBENCH_OPENROUTER_MODELS` is a JSON object keyed by OpenRouter model id
that sets per-model routing:

```bash
MEMORYBENCH_OPENROUTER_MODELS='{"openai/gpt-4.1-mini":{"reasoning":{"enabled":false},"provider":{"allow_fallbacks":true},"maxTokens":2048}}'
```

Each entry accepts `provider` (OpenRouter routing preferences), `reasoning`
(OpenRouter reasoning settings), and `maxTokens`. The checkpoint and report
record each OpenRouter model's settings and effective `maxTokens`. An entry for
a model the run does not use as answering model or judge fails the run and
names the key.

When the answering model, the judge, or the Dreaming provider family uses
OpenRouter, the wrapper saves a price and spend snapshot (key status plus the
model's endpoints) before and after the run under
`memorybench/data/openrouter-snapshots/<run id>/start.json` and `end.json`. For
`run` and `ingest` it takes the models from the run plan, so a resumed run is
covered. Other commands read models from `-j`/`--judge`, `-m`/`--answering-model` (including
`--flag=value`), `SIGNET_BENCH_JUDGE`, and `SIGNET_BENCH_ANSWERING_MODEL`,
authenticates with `OPENROUTER_API_KEY` only, and uses
`SIGNET_BENCH_OPENROUTER_BASE_URL` when set. Each request times out after 15
seconds. A failed fetch is recorded as an error in the snapshot and does not
change the run's result.

To run Dreaming through OpenRouter, set
`SIGNET_BENCH_DREAMING_PROVIDER_FAMILY=openrouter`. The Dreaming model then
defaults to `deepseek/deepseek-v4.1-flash-1017`, the endpoint to
`https://openrouter.ai/api/v1`, and the credential to `OPENROUTER_API_KEY`.

### Local model servers

To keep every model call local, point Dreaming at an OpenAI-compatible server
and use `local:` (or a plain model name with `OPENAI_BASE_URL`) for answering
and judging:

```bash
MODEL="your-served-model-name"
SIGNET_BENCH_DREAMING_PROVIDER_FAMILY=openai-compatible \
SIGNET_BENCH_DREAMING_ENDPOINT=http://127.0.0.1:8000/v1 \
SIGNET_BENCH_DREAMING_MODEL="$MODEL" \
SIGNET_BENCH_ANSWERING_MODEL="local:$MODEL" \
SIGNET_BENCH_JUDGE="local:$MODEL" \
bun run bench -- --limit 6
```

A loopback Dreaming endpoint needs no API key. `MEMORYBENCH_LOCAL_MAX_TOKENS`,
`MEMORYBENCH_LOCAL_REASONING_EFFORT`, and `MEMORYBENCH_LOCAL_THINKING_BUDGET`
tune `local:` requests. For a GPU-hosted run with vLLM, see
`scripts/bench-runpod/README.md`.

## BEAM

BEAM (`beam-1m`, `beam-10m`) tests ten memory abilities over 1M- and
10M-token conversations. It needs a prepared snapshot. Runs never download.

```bash
cd memorybench
bun run src/index.ts beam prepare --tiers 1M
cd ..
bun run bench -- -b beam-1m --evaluation-profile custom-judge \
  --data-path ./data/benchmarks/beam --dataset-revision <fingerprint> --sample 1
```

- `beam prepare` downloads the pinned Hugging Face revision, verifies each
  file's SHA-256, checks for 35 chats and 700 questions (1M) or 10 chats and
  200 questions (10M), and writes an immutable snapshot named by its
  fingerprint. It prints the fingerprint and the flags to run it. `--tiers`
  accepts `1M`, `10M`, or `1M,10M`; `--data-path` defaults to
  `./data/benchmarks/beam` relative to `memorybench/`.
- The questions of one conversation share one ingest. Sessions are ingested in
  order.
- Questions are scored per rubric nugget (0, 0.5, or 1) with the paper's judge
  prompt; event ordering uses normalized Kendall tau-b. The score is the
  macro-average over the ten abilities, and pass accuracy (score at least 0.5)
  is reported separately.
- `--evaluation-profile paper` (default) requires `gpt-4.1-mini` (or
  `openrouter:openai/gpt-4.1-mini`) as judge and allows `--retrieval-top-k`
  5, 10, 15, or 20 (default 5). It reports `beamScore` for a complete tier and
  `beamScorePartial` otherwise.
- `--evaluation-profile custom-judge` keeps the same prompts and scoring with
  any judge and Top-K 1 to 100, and reports `beamRubricScore` or
  `beamRubricScorePartial`, so a number from another judge is never labeled a
  paper score.

Benchmark options (`--data-path`, `--dataset-revision`, `--retrieval-top-k`,
`--evaluation-profile`) are stored in the checkpoint. A resumed run reuses them
and fails on a conflicting value instead of mixing two configurations in one
report.

## Dreaming contract scenarios

`dreaming-scenarios` is a committed synthetic corpus
(`memorybench/config/dreaming-gate/`) for the `signet-dreaming` path. It
downloads nothing. Each scenario has fixed source text, scopes, relevant
sessions, and exact supporting quotes.

The `memorybench-dreaming-gate` CI workflow runs deterministic tests that check
the corpus is well-formed and that the provider keeps per-session capture and
recall scopes. It calls no model or judge, so it is not a quality result. A
live run uses the ordinary provider and phases:

```bash
cd memorybench
bun run src/index.ts run -p signet-dreaming -b dreaming-scenarios -r dreaming-contract
```

Run it against a daemon you started for benchmarking, with
`SIGNET_BENCH_DAEMON_URL` set, or pass `-b dreaming-scenarios` to
`bun run bench`.

## Split ingest and evaluation

`bun run bench:ingest` runs MemoryBench's `ingest` command (ingest and
indexing). `bun run bench:evaluate` continues the same run from the search
phase (`--resume run --from-phase search`) without `--force`. Use the same
`--workspace` and `SIGNET_BENCH_RUN_ID` for both, so evaluation reads the
ingested database and checkpoint:

```bash
export RUN_ID="lme-split-$(date -u +%Y%m%dT%H%M%SZ)"
export WORKSPACE=".bench/workspaces/lme-split"

SIGNET_BENCH_RUN_ID="$RUN_ID" \
bun run bench:ingest -- --no-build --workspace "$WORKSPACE" --limit 6 --concurrency-ingest 1

SIGNET_BENCH_RUN_ID="$RUN_ID" \
bun run bench:evaluate -- --no-build --workspace "$WORKSPACE"
```

With the `dreaming` profile, ingest uses only the Dreaming model. With
`--profile rules`, ingest also runs harness-side extraction, so you can extract
with a small fast model and answer and judge with a larger one:

```bash
OPENAI_API_KEY=dummy \
OPENAI_BASE_URL=http://127.0.0.1:8000/v1 \
MEMORYBENCH_EXTRACTION_MODEL=google/gemma-4-E4B-it \
SIGNET_BENCH_RUN_ID="$RUN_ID" \
bun run bench:ingest -- --profile rules --no-build --workspace "$WORKSPACE" --limit 6

# Swap the server for the answer/judge model, then:
OPENAI_API_KEY=dummy \
OPENAI_BASE_URL=http://127.0.0.1:8000/v1 \
SIGNET_BENCH_ANSWERING_MODEL=google_gemma-4-26B-A4B-it-Q5_K_M.gguf \
SIGNET_BENCH_JUDGE=google_gemma-4-26B-A4B-it-Q5_K_M.gguf \
SIGNET_BENCH_RUN_ID="$RUN_ID" \
bun run bench:evaluate -- --profile rules --no-build --workspace "$WORKSPACE"
```

The isolated daemon still needs a Dreaming credential or a local Dreaming
endpoint (see [Local model servers](#local-model-servers)).

`--ingest-openrouter` applies to `bench:ingest` only. It sets
`OPENAI_API_KEY` from `OPENROUTER_API_KEY` (falling back to `OPENAI_API_KEY`),
`OPENAI_BASE_URL` to `SIGNET_BENCH_OPENROUTER_BASE_URL` or
`https://openrouter.ai/api/v1`, and `MEMORYBENCH_EXTRACTION_MODEL` to
`SIGNET_BENCH_OPENROUTER_MODEL`, the existing `MEMORYBENCH_EXTRACTION_MODEL`,
or `inception/mercury-2`. It only changes harness-side extraction, so it has
an effect with `--profile rules`. It does not change answering or judging in
a later `bench:evaluate`. To keep the key out of shell history, store it with
`signet secret put OPENROUTER_API_KEY` and inject it into the command's
environment.

`MEMORYBENCH_SESSION_CONCURRENCY` sets how many of one question's sessions are
ingested at once (default 1, at most 16). It changes speed, not what is
written or how answers are scored.

## Reuse a workspace

Clean runs use a fresh temporary database. For tuning you can keep and reuse a
workspace under `.bench/`, which Git ignores:

```bash
bun run bench -- --workspace .bench/workspaces/longmemeval-tuning --sample 1
```

The usual pattern is one expensive ingest followed by repeated
`bench:evaluate` runs against the same database (see
[Split ingest and evaluation](#split-ingest-and-evaluation)). Ingest again
whenever the change affects what gets written to Signet:

- extraction or Dreaming prompts or models
- the structured entity, aspect, or hint schema
- the `/api/memory/remember` request shape
- graph persistence
- embedding provider, model, dimensions, or indexing
- dataset selection or question sampling

Changes that only affect recall after ingest (search thresholds, traversal,
reranking, context packing, answer model, judge model) can reuse the
workspace.

Label results from a reused workspace as a warmed dev workspace. A comparable
score needs a fresh workspace and the intended production model
configuration.

### Retrieval ablation

To measure what the graph adds, compare two retrieval passes over the same
ingested workspace: one as configured, and one with
`memory.pipelineV2.graph.enabled` and `memory.pipelineV2.traversal.enabled` set
to `false` in the workspace's `agent.yaml`.

Rerunning the same run id with `-f search` does not produce the second pass.
`-f` only selects phases; questions whose search already completed are
skipped, and the report is rebuilt from the old results. Each pass needs its
own checkpoint with search and later phases reset. The MemoryBench CLI has no
option for that; the `POST /api/runs/start` route of `memorybench serve` copies
one from a source run when you pass `sourceRunId` and `fromPhase`.

Compare the retrieval aggregates (`hitAtK`, `recallAtK`, `mrr`, `ndcg`), not
answer accuracy alone.

## Autoresearch canary

Random samples change between runs, so a better score can just mean an easier
sample. For tuning, use the fixed LongMemEval canary in
`memorybench/config/autoresearch/longmemeval-canary-12.txt`. It mixes known
failure targets with stable controls across all six LongMemEval question
types. Change it only when you intend to reset the comparison.

1. Pick one hypothesis.
2. Make the smallest code or prompt change that tests it.
3. Run the canary with the same models.
4. Keep the change only if the canary improves without regressions.
5. Add new failures from exploration runs to the failure queue, or propose a
   canary update separately.

`scripts/autoresearch-memorybench.ts` handles the mechanics:

```bash
bun scripts/autoresearch-memorybench.ts status
bun scripts/autoresearch-memorybench.ts ids
bun scripts/autoresearch-memorybench.ts triage --run-id <run-id> --write-queue
bun scripts/autoresearch-memorybench.ts record --run-id <run-id> --note "<note>"
bun scripts/autoresearch-memorybench.ts compare --base <old-run-id> --candidate <new-run-id>
bun scripts/autoresearch-memorybench.ts run-canary
```

`run-canary` ingests the canary into `.bench/workspaces/lme-canary12` and then
evaluates it, using the `rules` profile with `--local-only`. It first prints
each phase's command and run plan, and runs them only with `--execute`. Every
model, including Dreaming, defaults to `http://127.0.0.1:8000/v1`: extraction
and Dreaming use `google/gemma-4-E4B-it`, and answer and judge use
`google_gemma-4-26B-A4B-it-Q5_K_M.gguf`, with answer and evaluate concurrency
1. Embeddings are `native`. A remote URL, or a reused workspace set up for a
remote model, is refused. After an executed evaluation it records the run and
writes the failure queue.

Options: `--run-id`, `--workspace`, `--base-url`, `--ingest-base-url`,
`--answer-base-url`, `--ingest-model`, `--answer-model`, `--judge-model`,
`--session-concurrency` (default 8), `--ingest-concurrency` (default 3),
`--answer-concurrency` and `--evaluate-concurrency` (default 1),
`--ingest-only`, and `--skip-ingest`. If the ingest and answer servers cannot
run at the same time:

```bash
bun scripts/autoresearch-memorybench.ts run-canary --ingest-only --execute
# swap model servers
bun scripts/autoresearch-memorybench.ts run-canary --skip-ingest --execute --run-id <same-run-id>
```

## Prompt-submit gate benchmark

This benchmark compares the prompt-submit hot path for a substantive
entity-context prompt with a low-signal greeting:

```bash
bun run build:core
bun scripts/bench-prompt-submit.ts
```

It prints prompt-submit latency, recall-stage timing, and synthetic embedding
call counts for both prompts. It uses a temporary database and a synthetic
embedding delay, and never reads the live workspace.
`SIGNET_PROMPT_SUBMIT_BENCH_ITERS` (default 20) sets the iteration count and
`SIGNET_PROMPT_SUBMIT_BENCH_EMBED_MS` (default 10) the synthetic delay.

## Standalone MemoryBench CLI

Run MemoryBench directly from `memorybench/` to benchmark providers other than
Signet. Install dependencies with `bun install` first.

```bash
cd memorybench
bun run src/index.ts run -p mem0 -b locomo -j gpt-4o -r my-test
bun run src/index.ts run -r my-test                      # continue a run
bun run src/index.ts run -r my-test -f search            # continue from a phase; completed work is skipped
bun run src/index.ts compare -p supermemory,mem0,zep -b locomo -s 5
bun run src/index.ts test -r my-test -q <question id>
bun run src/index.ts status -r my-test
bun run src/index.ts show-failures -r my-test
bun run src/index.ts serve                               # web UI, API on port 3001
```

| Command | Description |
|---------|-------------|
| `run` | Full pipeline: ingest, indexing, search, answer, evaluate, report |
| `compare` | Run one benchmark across several providers (`-p a,b,c`) |
| `ingest` | Ingest and index only |
| `search` | Search phase only |
| `test` | One question: search, answer, evaluate |
| `status` | Run progress |
| `list-questions` | Browse a benchmark's questions |
| `show-failures` | Failed questions with full debugging data |
| `serve` | Web UI |
| `beam prepare` | Download, verify, and convert the pinned BEAM dataset |
| `help` | Help; `help providers`, `help models`, `help benchmarks` |

Providers: `supermemory`, `mem0`, `zep`, `filesystem`, `rag`, `signet`,
`signet-dreaming`, `signet-supermemory-parity`. The Signet providers need
`SIGNET_BENCH_DAEMON_URL` (or `SIGNET_BASE_URL`); `bun run bench` sets it.

Benchmarks: `locomo`, `longmemeval`, `convomem`, `dreaming-scenarios`,
`beam-1m`, `beam-10m`. LoCoMo, LongMemEval, and ConvoMem download on first
use.

`run` options: `-p`, `-b`, `-j` (default `gpt-4o`), `-r` (generated as
`run-<date>-<time>` when omitted), `-m` (default `gpt-4o`), `-l`/`--limit`,
`-s`/`--sample`, `--sample-type consecutive|random`, `-t`/`--type`,
`-q`/`--question-id`, `--question-ids-file`, `-f`/`--from-phase`, `--force`,
`--concurrency N`, `--concurrency-<phase> N` for `ingest`, `indexing`,
`search`, `answer`, and `evaluate`, and the BEAM options above. A new run needs
`-p` and `-b`; rerunning an existing id continues it unless you pass `--force`, which restarts
it with the same provider and benchmark (unless `-p` or `-b` says otherwise) and
the default models.

## Reports

MemoryBench writes each run to `memorybench/data/runs/<run id>/`, which Git
ignores:

- `checkpoint.json`: run state and per-question phase progress
- `results/`: search results per question
- `report.json`: the final report

Attach a report to a PR or release note only when benchmark numbers justify a
memory-system change.

`report.json` contains:

- `summary`: total, correct, and accuracy. `byQuestionType` has per-type
  accuracy, latency, and retrieval metrics.
- `retrieval`: Hit@K, precision, recall, F1, MRR, and NDCG at K, for
  benchmarks without their own scoring protocol (not BEAM). When the dataset
  marks relevant sessions, hits are matched against them; otherwise the judge
  model rates each retrieved item, which adds model calls.
- `latency` per phase, and `tokens` for the answer prompt (base prompt and
  retrieved context). Context tokens are counted client-side; GLM uses the
  `o200k_base` tokenizer as a GPT-4o proxy, recorded as `contextTokenizer`.
- `memscore` and `memscoreComponents`: quality, average search latency in
  milliseconds, and average context tokens, shown as
  `accuracy% / latencyMs / contextTokens`. Quality is the benchmark's primary
  metric when it defines one (BEAM's rubric score). It is a triple on purpose,
  so a cheaper or faster provider is not hidden behind one number.
- `usage`: API-reported tokens per role, each with a list-price
  `estimatedCostUsd` when the model has pricing in
  `memorybench/src/utils/models.ts`:
  - `usage.answer` and `usage.judge` (every rubric and retry call)
  - `usage.extraction` for harness-side extraction (`filesystem`, `rag`, and
    `signet` with the `rules` profile)
  - `usage.dreaming` for Dreaming passes observed through
    `GET /api/dream/status`, with `passesWithoutUsage` for passes the daemon
    reported without token counts. It has pass and token counts only, with no
    cost estimate.
  - `usage.ablation` for the derived-only answers below

  Requests whose response omitted usage are counted in `unreportedRequests`
  and get no cost estimate.
- `transcriptReliance`: for Signet providers, when recall returns raw
  transcript evidence, the harness answers and judges a second time with only
  derived memories. This section compares the two scores and the extra context
  tokens. The second pass makes extra model calls.
- `recallSources`: attributes each question's retrieved hits to memories,
  transcript evidence (`supplementary: true` hits from the daemon's recall
  response), both, none, or unknown (no recorded hit sources), overall, per
  question type, and for correctly answered questions only. It also records
  the `transcript_evidence_limit` the wrapper set, or omits it when the run
  used the daemon default.

The CLI summary prints accuracy and MemScore at the end of a run.

## Environment variables

### Wrapper and Signet provider

| Variable | Effect |
|----------|--------|
| `SIGNET_BENCH_FULL=1` | Same as `--full`. |
| `SIGNET_BENCH_SKIP_BUILD=1` | Same as `--no-build`. |
| `SIGNET_BENCH_KEEP_WORKSPACE=1` | Same as `--keep-workspace`. |
| `SIGNET_BENCH_RESUME=1` | Same as `--resume`. |
| `SIGNET_BENCH_PROFILE` | `dreaming` (default), `rules`, or `supermemory-parity`. |
| `SIGNET_BENCH_RUN_ID` | MemoryBench run id. |
| `SIGNET_BENCH_JUDGE` | Judge model, default `glm-5.3-flash`. |
| `SIGNET_BENCH_ANSWERING_MODEL` | Answering model, default `glm-5.3-flash`. |
| `SIGNET_BENCH_SAMPLE_PER_TYPE` | Default sample size per question type, default 1. |
| `SIGNET_BENCH_AGENT_ID` | Agent for `rules` and `supermemory-parity`, default `memorybench`. |
| `SIGNET_BENCH_PROJECT` | Project for those profiles, default `memorybench`. |
| `SIGNET_BENCH_DAEMON_URL` | Daemon URL for the Signet providers. Set by the wrapper; `SIGNET_BASE_URL` is a fallback. |
| `SIGNET_BENCH_REQUEST_TIMEOUT_MS` | Per-request daemon timeout, default 60000. |
| `SIGNET_BENCH_PRESSURE_RETRY_SECS` | How long to keep retrying daemon 429 responses and 503 responses with `Retry-After`, default 10800. |
| `SIGNET_BENCH_SESSION_CONCURRENCY` | Fallback for `MEMORYBENCH_SESSION_CONCURRENCY`. |
| `SIGNET_BENCH_INGEST_OPENROUTER=1` | Same as `--ingest-openrouter`. |
| `SIGNET_BENCH_OPENROUTER_MODEL` | Extraction model for `--ingest-openrouter`, default `inception/mercury-2`. |
| `SIGNET_BENCH_OPENROUTER_BASE_URL` | OpenRouter base URL for `--ingest-openrouter` and the price snapshots. |
| `SIGNET_BENCH_CAPTURE_WAIT_SECS` | Max wait for a question's transcript captures, default 1800. |
| `SIGNET_BENCH_RECALL_TRANSCRIPT_EVIDENCE_LIMIT` | Integer 0 to 5 written to `search.transcript_evidence_limit` (0 disables transcript evidence). Unset uses the daemon default. |

### Dreaming

| Variable | Effect |
|----------|--------|
| `SIGNET_BENCH_DREAMING_PROVIDER_FAMILY` | Executor family, default `zai-coding-cn`. `openrouter` switches the defaults below; `openai-compatible` keeps the endpoint; `openai-codex` uses a subscription session instead of an API key. |
| `SIGNET_BENCH_DREAMING_MODEL` | Model for setup and Dreaming, default `glm-5.3-flash` (`deepseek/deepseek-v4.1-flash-1017` for `openrouter`). |
| `SIGNET_BENCH_DREAMING_ENDPOINT` | Model endpoint, default `https://open.bigmodel.cn/api/coding/paas/v4` (`https://openrouter.ai/api/v1` for `openrouter`). |
| `SIGNET_BENCH_DREAMING_API_KEY` | Daemon credential. Defaults to `ZAI_API_KEY` (`OPENROUTER_API_KEY` for `openrouter`). Not needed for a loopback endpoint. |
| `SIGNET_BENCH_DREAMING_CONCURRENCY` | Concurrent Dreaming passes, integer 1 to 256, default 6. |
| `SIGNET_BENCH_DREAMING_WAIT_SECS` | Max time to drain the Dreaming backlog, default 720. |
| `SIGNET_BENCH_DREAMING_POLL_SECS` | Drain poll interval in seconds, default 1, at most 5. |
| `SIGNET_BENCH_EMBEDDING_WAIT_SECS` | Max wait for Dreaming's memories to be embedded, default 1800. |
| `SIGNET_BENCH_DREAMING_CODEMODE` | `1`/`true` or `0`/`false` sets `memory.dreaming.codemode`; unset keeps the product default. |
| `SIGNET_BENCH_DREAMING_MAX_OUTPUT_TOKENS` | Integer 1000 to 1000000 written to `memory.dreaming.maxOutputTokens`. |
| `SIGNET_BENCH_DREAMING_TIMEOUT_MS` | Integer 30000 to 1800000 written to `memory.dreaming.timeout`. |
| `SIGNET_BENCH_DREAMING_THINKING` | JSON object with a `format` string, written to the background target's `thinking`. |
| `SIGNET_BENCH_DREAMING_OPENROUTER` | JSON object with only `reasoning` and `provider` keys, merged into the background target's `openrouter` block. |
| `SIGNET_BENCH_DREAMING_CONTEXT_WINDOW` | Integer 8192 to 2000000 written as `contextWindow` on every background target model. |
| `SIGNET_BENCH_DREAMING_POLICIES_FILE` | Path to a JSON object mapping `hygiene`, `content`, or `combined` to non-empty policy text (at most 64,000 characters each), written to `memory.dreaming.policies`. Unlisted pass types keep their defaults. When unset, an existing workspace keeps whatever policies it has. |

### MemoryBench

| Variable | Effect |
|----------|--------|
| `MEMORYBENCH_EXTRACTION_MODEL` | Harness-side extraction model, default `gpt-4o`. |
| `MEMORYBENCH_EXTRACTION_MAX_TOKENS` | Markdown extraction output cap, default 1200. |
| `MEMORYBENCH_STRUCTURED_EXTRACTION_MAX_TOKENS` | Structured extraction output cap, default 1800. |
| `MEMORYBENCH_STRUCTURED_EXTRACTION_CONTENT_CHARS` | Session characters sent to structured extraction, default 18000. |
| `MEMORYBENCH_SESSION_CONCURRENCY` | Sessions of one question ingested at once, default 1, at most 16. |
| `MEMORYBENCH_OPENROUTER_MODELS` | Per-model OpenRouter settings. See [OpenRouter](#openrouter). |
| `MEMORYBENCH_LOCAL_MAX_TOKENS` | Output cap for `local:` models, default 16000. |
| `MEMORYBENCH_LOCAL_REASONING_EFFORT` | Reasoning effort for `local:` models. |
| `MEMORYBENCH_LOCAL_THINKING_BUDGET` | `thinking_token_budget` for `local:` models. |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | OpenAI credential and an optional OpenAI-compatible base URL. |
| `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY` | Anthropic and Google credentials. |
| `ZAI_API_KEY`, `ZAI_BASE_URL` | Z.ai credential; base URL defaults to `https://open.bigmodel.cn/api/coding/paas/v4`. |
| `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL` | OpenRouter credential; base URL defaults to `https://openrouter.ai/api/v1`. |
| `OPENROUTER_HTTP_REFERER` (or `OPENROUTER_SITE_URL`), `OPENROUTER_APP_NAME` | OpenRouter attribution headers; the app name defaults to `Signet MemoryBench`. |
| `LOCAL_LLM_BASE_URL`, `LOCAL_LLM_API_KEY` | Server for `local:` models, default `http://127.0.0.1:8000/v1` and `local`. |
| `SUPERMEMORY_API_KEY`, `SUPERMEMORY_BASE_URL` | Supermemory credential; base URL defaults to `https://api.supermemory.ai`. |
| `MEM0_API_KEY`, `ZEP_API_KEY` | Mem0 and Zep credentials. |
