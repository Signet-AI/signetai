---
title: "Benchmarks"
description: "Run Signet's MemoryBench benchmarks, choose a profile and models, and read the reports."
---

Signet's memory benchmarks run through MemoryBench, the harness in
`memorybench/`. `bun run bench` starts an isolated Signet daemon and runs
MemoryBench against it. To benchmark other providers, use the
[standalone CLI](#standalone-memorybench-cli).

Signet does not publish a headline score on this page. Tracked runs are in the
[run ledger](https://github.com/Signet-AI/signetai/blob/main/.agents/skills/benchmarking/results/ledger.jsonl).
They are sample runs, not full-benchmark scores.

## Before you run

- Use the Bun version pinned in the root `package.json`. If another `bun`
  shadows it, run `bun scripts/bench-memory.ts` with the pinned Bun instead of
  `bun run bench`.
- Set `ZAI_API_KEY`. The default Dreaming, answering, and judge models are GLM
  models on Z.ai. See [Models](#models) for other providers and local servers.
- Put credentials in the environment or in `memorybench/.env`, which Git
  ignores. The environment wins.

## Run a benchmark

```bash
bun run bench -- --dry-run   # print the plan and commands, run nothing
bun run bench
```

`bun run bench` builds the workspace, sets up a temporary Signet workspace,
starts its daemon on a free loopback port, runs LongMemEval with the `dreaming`
profile, and then deletes the temporary workspace. It does not use your own
workspace.

The default run takes one question per LongMemEval question type. Before it
starts, it prints the run id, the daemon's dashboard URL, and a `Run plan:` line
with the models, endpoints, and question selection it will use. The question
count is `null` until the dataset has been downloaded.

### Choose questions

```bash
bun run bench -- --full                      # every question
bun run bench -- --limit 20                  # first 20 questions
bun run bench -- --sample 3                  # 3 questions per question type
bun run bench -- --sample 3 --sample-type random
bun run bench -- --full --type temporal-reasoning
bun run bench -- --question-id 32260d93 --question-id 54026fce
bun run bench -- --question-ids-file config/autoresearch/longmemeval-canary-12.txt
```

- LongMemEval types are `single-session-user`, `single-session-assistant`,
  `single-session-preference`, `multi-session`, `temporal-reasoning`, and
  `knowledge-update`.
- `--type` and `--question-id` can be repeated or take comma-separated values.
- `--question-ids-file` reads one id per line. Give an absolute path or one
  relative to `memorybench/`.
- `--type` alone still samples one question per type. Add `--full` to run every
  question of that type.
- Each LongMemEval question has its own set of sessions, so a few questions can
  still ingest many sessions.

### Wrapper flags

The wrapper passes every flag it does not know to MemoryBench.

| Flag | Effect |
|------|--------|
| `--dry-run` | Print the run plan and commands, then exit. |
| `--local-only` | Refuse a `run` or `ingest` configured to use a model or embedding provider off this machine, or a memory provider other than Signet. Turns off daemon telemetry. Dataset and embedding model downloads are still allowed. |
| `--full` | Run every question instead of the default sample. |
| `--profile <name>` | `dreaming` (default), `rules`, or `supermemory-parity`. See [Profiles](#profiles). |
| `--no-build` | Skip the build. |
| `--keep-workspace` | Keep the temporary workspace after the run. |
| `--workspace <path>` | Use this workspace and keep it. An existing one is reused. |
| `--port <n>` | Daemon port instead of a free one. |
| `--resume` | Continue an existing run instead of restarting it. |
| `--reset` | Restart the run (the default). Overrides `SIGNET_BENCH_RESUME=1`. |
| `--ingest-openrouter` | With `bench:ingest` and the `rules` profile, extract through OpenRouter. |

### Continue a run

Start the run with a kept workspace. To continue it, pass the run id it printed
and the same workspace, without `-p` or `-b`:

```bash
bun run bench -- --workspace .bench/workspaces/tuning
bun run bench -- --workspace .bench/workspaces/tuning -r <run-id>
```

The run keeps its questions, judge, and answering model. Pass `--force` to
restart it.

## Profiles

| Profile | Ingest | Use |
|---------|--------|-----|
| `dreaming` | Captures each session as a transcript, then runs [Dreaming](/pipeline/) until nothing is left to process | The default, and the one to report. It follows the path a user's memory takes. |
| `rules` | The harness extracts memories with an LLM and saves them | Structured-ingest baseline |
| `supermemory-parity` | Saves raw session JSON | Diagnostic for comparing against Supermemory |

Do not report `rules` or `supermemory-parity` numbers as Signet results.

`bun run bench` measures a default Signet install, apart from the settings under
[Environment variables](#environment-variables). When a benchmark shows a better
value, change the product default instead of adding bench-only configuration.

## Models

The answering model (`-m`), the judge (`-j`), and harness-side extraction
(`MEMORYBENCH_EXTRACTION_MODEL`) accept any name below. The daemon calls the
Dreaming model itself, so it is set with the
[`SIGNET_BENCH_DREAMING_*`](#dreaming) variables.

| Model name | Provider | Credential |
|------------|----------|------------|
| `glm-5.3-flash`, `glm-5.3-flash-thinking`, other `glm-*` | Z.ai | `ZAI_API_KEY` |
| `sonnet-4.5`, `claude-*`, and other Anthropic aliases | Anthropic | `ANTHROPIC_API_KEY` |
| `gemini-*` | Google | `GOOGLE_API_KEY` |
| `openrouter:<model id>` | OpenRouter | `OPENROUTER_API_KEY` |
| `local:<model id>` | OpenAI-compatible local server | None by default |
| Any other name, such as `gpt-4o` | OpenAI, or the server at `OPENAI_BASE_URL` | `OPENAI_API_KEY` |

Run `bun run src/index.ts help models` in `memorybench/` for the aliases.

Numbers from different answering or judge models are not comparable. Compare
Signet with the `filesystem` and `rag` baselines run on the same models.

### OpenRouter

```bash
SIGNET_BENCH_DREAMING_PROVIDER_FAMILY=openrouter \
SIGNET_BENCH_ANSWERING_MODEL=openrouter:openai/gpt-4.1-mini \
SIGNET_BENCH_JUDGE=openrouter:openai/gpt-4.1-mini \
bun run bench
```

`MEMORYBENCH_OPENROUTER_MODELS` sets routing for the answering and judge models.
It is a JSON object keyed by model id. Each entry accepts `provider`,
`reasoning`, and `maxTokens`:

```bash
MEMORYBENCH_OPENROUTER_MODELS='{"openai/gpt-4.1-mini":{"provider":{"allow_fallbacks":true},"maxTokens":2048}}'
```

Runs that use OpenRouter save prices and key usage before and after the run in
`memorybench/data/openrouter-snapshots/<run id>/`.

### Local model servers

```bash
MODEL="your-served-model-name"
SIGNET_BENCH_DREAMING_PROVIDER_FAMILY=openai-compatible \
SIGNET_BENCH_DREAMING_ENDPOINT=http://127.0.0.1:8000/v1 \
SIGNET_BENCH_DREAMING_MODEL="$MODEL" \
SIGNET_BENCH_ANSWERING_MODEL="local:$MODEL" \
SIGNET_BENCH_JUDGE="local:$MODEL" \
bun run bench -- --local-only --limit 6
```

A loopback Dreaming endpoint needs no API key. To run LongMemEval with a local
model on a rented GPU, use the
[RunPod kit](https://github.com/Signet-AI/signetai/blob/main/scripts/bench-runpod/README.md).

## Split ingest and evaluation

Ingest is the expensive part. `bench:ingest` runs it alone, and `bench:evaluate`
continues the same run from search. Use the same workspace and run id for both,
and name the answering and judge models for evaluation:

```bash
export SIGNET_BENCH_RUN_ID="lme-split-1"
export WORKSPACE=".bench/workspaces/lme-split"

bun run bench:ingest -- --workspace "$WORKSPACE" --limit 6

SIGNET_BENCH_ANSWERING_MODEL=glm-5.3-flash \
SIGNET_BENCH_JUDGE=glm-5.3-flash \
bun run bench:evaluate -- --no-build --workspace "$WORKSPACE"
```

Git ignores `.bench/`. You can swap model servers between the two steps.

Ingest again after any change to what Signet stores: extraction or Dreaming
prompts and models, the remember request, graph persistence, embeddings, or the
question selection. Changes to recall, answering, or judging can reuse the
workspace.

Label results from a reused workspace as such. A comparable score needs a fresh
workspace.

### Retrieval ablation

To measure what the graph adds, compare two retrieval passes over one ingested
workspace: one as configured, and one with `memory.pipelineV2.graph.enabled` and
`memory.pipelineV2.traversal.enabled` set to `false` in its `agent.yaml`.

Repeating `-f search` on a finished run skips completed questions, so each pass
needs its own run. Start the web server with
`bun run bench -- --workspace "$WORKSPACE" serve`, then send
`POST /api/runs/start` to port 3001 with `sourceRunId`, `fromPhase: "search"`, a
new `runId`, and the source run's `provider`, `benchmark`, and `judgeModel`.
Compare `hitAtK`, `recallAtK`, `mrr`, and `ndcg`, not accuracy alone.

## BEAM

BEAM (`beam-1m`, `beam-10m`) tests ten memory abilities over conversations of 1M
and 10M tokens. Prepare the dataset first:

```bash
cd memorybench
bun run src/index.ts beam prepare --tiers 1M   # 1M, 10M, or 1M,10M
cd ..
bun run bench -- -b beam-1m --evaluation-profile custom-judge \
  --dataset-revision <fingerprint> --sample 1
```

`beam prepare` prints the fingerprint.

| Option | Meaning |
|--------|---------|
| `--data-path <dir>` | Dataset directory, relative to `memorybench/`. Default `./data/benchmarks/beam`. |
| `--dataset-revision <fingerprint>` | Prepared snapshot to use. |
| `--evaluation-profile <name>` | `paper` (default) needs `gpt-4.1-mini` as the judge. `custom-judge` accepts any judge. |
| `--retrieval-top-k <n>` | Default 5. `paper` allows 5, 10, 15, or 20; `custom-judge` allows 1 to 100. |

The report gives `beamScore` for the `paper` profile and `beamRubricScore` for
`custom-judge`, with a `Partial` suffix when the run does not cover the whole
tier. Do not present a `custom-judge` number as a paper score.

## Dreaming scenarios

`dreaming-scenarios` is a small synthetic corpus that checks source provenance,
corrections, and agent isolation. It downloads nothing:

```bash
bun run bench -- -b dreaming-scenarios --full
```

## Autoresearch canary

For tuning, use the fixed 12-question LongMemEval canary instead of random
samples, which change between runs. Change one thing, run the canary with the
same models, and keep the change only if the canary improves without
regressions.

```bash
bun scripts/autoresearch-memorybench.ts run-canary             # print the plan
bun scripts/autoresearch-memorybench.ts run-canary --execute
bun scripts/autoresearch-memorybench.ts compare --base <old-run-id> --candidate <new-run-id>
bun scripts/autoresearch-memorybench.ts triage --run-id <run-id> --write-queue
bun scripts/autoresearch-memorybench.ts record --run-id <run-id> --note "<note>"
bun scripts/autoresearch-memorybench.ts status
bun scripts/autoresearch-memorybench.ts ids
```

`run-canary` uses the `rules` profile and local models only.

| Option | Default |
|--------|---------|
| `--base-url` | `http://127.0.0.1:8000/v1` |
| `--ingest-base-url`, `--answer-base-url` | `--base-url` |
| `--ingest-model` | `google/gemma-4-E4B-it` |
| `--answer-model` | `google_gemma-4-26B-A4B-it-Q5_K_M.gguf` |
| `--judge-model` | `--answer-model` |
| `--workspace` | `.bench/workspaces/lme-canary12` |
| `--run-id` | Generated |
| `--session-concurrency` | 8 |
| `--ingest-concurrency` | 3 |
| `--answer-concurrency`, `--evaluate-concurrency` | 1 |

If the ingest and answer servers cannot run at the same time:

```bash
bun scripts/autoresearch-memorybench.ts run-canary --ingest-only --execute
# swap model servers
bun scripts/autoresearch-memorybench.ts run-canary --skip-ingest --execute --run-id <same-run-id>
```

## Prompt-submit benchmark

This measures prompt-submit latency for a substantive prompt and a greeting. It
uses a temporary database:

```bash
bun run build:core
bun scripts/bench-prompt-submit.ts
```

Set `SIGNET_PROMPT_SUBMIT_BENCH_ITERS` (default 20) for the iteration count and
`SIGNET_PROMPT_SUBMIT_BENCH_EMBED_MS` (default 10) for the synthetic embedding
delay.

## Standalone MemoryBench CLI

Run MemoryBench from `memorybench/` to benchmark other providers:

```bash
cd memorybench
bun install
bun run src/index.ts run -p mem0 -b locomo -j gpt-4o -r my-test
bun run src/index.ts run -r my-test                      # continue a run
bun run src/index.ts compare -p supermemory,mem0,zep -b locomo -s 5
```

| Command | Description |
|---------|-------------|
| `run` | Full pipeline: ingest, indexing, search, answer, evaluate, report |
| `compare` | Run one benchmark across several providers (`-p a,b,c`) |
| `ingest` | Ingest and index only |
| `search` | Search phase only |
| `test` | One question (`-q`): search, answer, evaluate |
| `status` | Run progress |
| `list-questions` | Browse a benchmark's questions |
| `show-failures` | Failed questions with their retrieved results |
| `serve` | Web UI, with its API on port 3001 |
| `beam prepare` | Prepare the [BEAM](#beam) dataset |
| `help` | Help; also `help providers`, `help models`, `help benchmarks` |

Providers: `supermemory`, `mem0`, `zep`, `filesystem`, `rag`, `signet`,
`signet-dreaming`, `signet-supermemory-parity`. The Signet providers need
`SIGNET_BENCH_DAEMON_URL`; `bun run bench` sets it.

Benchmarks: `longmemeval`, `locomo`, `convomem`, `beam-1m`, `beam-10m`,
`dreaming-scenarios`.

| `run` option | Meaning |
|--------------|---------|
| `-p`, `--provider` | Provider. Required for a new run. |
| `-b`, `--benchmark` | Benchmark. Required for a new run. |
| `-r`, `--run-id` | Run id. Generated when omitted. |
| `-j`, `--judge` | Judge model, default `gpt-4o`. |
| `-m`, `--answering-model` | Answering model, default `gpt-4o`. |
| `-l`, `--limit` | First N questions. |
| `-s`, `--sample` | N questions per question type. |
| `--sample-type` | `consecutive` (default) or `random`. |
| `-t`, `--type` | Only these question types. |
| `-q`, `--question-id`, `--question-ids-file` | Only these questions. |
| `-f`, `--from-phase` | Start from this phase. Completed questions are skipped. |
| `--concurrency` | Concurrency for every phase. |
| `--concurrency-<phase>` | Concurrency for `ingest`, `indexing`, `search`, `answer`, or `evaluate`. |
| `--force` | Restart an existing run. |

## Reports

Each run is written to `memorybench/data/runs/<run id>/`, which Git ignores.
`report.json` is the final report, `results/` holds the search results per
question, and `checkpoint.json` holds the run state.

`report.json` contains:

| Field | Contents |
|-------|----------|
| `summary` | Total, correct, and accuracy. |
| `byQuestionType` | Accuracy, latency, and retrieval metrics per question type. |
| `retrieval` | Hit, precision, recall, and F1 at K, MRR, and NDCG. Not reported for BEAM. |
| `latency` | Latency per phase. |
| `tokens` | Answer prompt and retrieved context tokens, counted locally. |
| `memscore` | Quality, average search latency, and average context tokens, as `accuracy% / latencyMs / contextTokens`. |
| `usage` | API-reported tokens for answering, judging, extraction, and Dreaming, with a cost estimate for models with known prices. |
| `transcriptReliance` | Scores with and without raw transcript evidence, for Signet providers. Measuring it makes extra model calls. |
| `recallSources` | Whether retrieved hits came from memories, transcript evidence, both, or neither. |

## Environment variables

### Runs

| Variable | Effect |
|----------|--------|
| `SIGNET_BENCH_FULL=1` | Same as `--full`. |
| `SIGNET_BENCH_SKIP_BUILD=1` | Same as `--no-build`. |
| `SIGNET_BENCH_KEEP_WORKSPACE=1` | Same as `--keep-workspace`. |
| `SIGNET_BENCH_RESUME=1` | Same as `--resume`. |
| `SIGNET_BENCH_INGEST_OPENROUTER=1` | Same as `--ingest-openrouter`. |
| `SIGNET_BENCH_PROFILE` | `dreaming` (default), `rules`, or `supermemory-parity`. |
| `SIGNET_BENCH_RUN_ID` | Run id. Generated when unset. |
| `SIGNET_BENCH_ANSWERING_MODEL` | Answering model, default `glm-5.3-flash`. |
| `SIGNET_BENCH_JUDGE` | Judge model, default `glm-5.3-flash`. |
| `SIGNET_BENCH_SAMPLE_PER_TYPE` | Questions per type in the default sample, default 1. |
| `SIGNET_BENCH_AGENT_ID` | Agent for `rules` and `supermemory-parity`, default `memorybench`. |
| `SIGNET_BENCH_PROJECT` | Project name, default `memorybench`. |
| `SIGNET_BENCH_DAEMON_URL` | Daemon for the standalone CLI's Signet providers. |
| `SIGNET_BENCH_REQUEST_TIMEOUT_MS` | Timeout per daemon request, default 60000. |
| `SIGNET_BENCH_PRESSURE_RETRY_SECS` | How long to retry when the daemon is busy, default 10800. |
| `SIGNET_BENCH_CAPTURE_WAIT_SECS` | Longest wait for a question's transcript captures, default 1800. |
| `SIGNET_BENCH_RECALL_TRANSCRIPT_EVIDENCE_LIMIT` | Transcript excerpts recall may return, 0 to 5. Unset uses the daemon default. |
| `SIGNET_BENCH_OPENROUTER_MODEL` | Extraction model for `--ingest-openrouter`, default `inception/mercury-2`. |
| `SIGNET_BENCH_OPENROUTER_BASE_URL` | OpenRouter URL for `--ingest-openrouter` and price snapshots, default `https://openrouter.ai/api/v1`. |

### Dreaming

The model variables apply when a workspace is created. A reused workspace keeps
its Dreaming model.

| Variable | Effect |
|----------|--------|
| `SIGNET_BENCH_DREAMING_PROVIDER_FAMILY` | `zai-coding-cn` (default), `openrouter`, `openai-compatible` for a custom endpoint, or `openai-codex` for a Codex subscription. |
| `SIGNET_BENCH_DREAMING_MODEL` | Default `glm-5.3-flash`, or `deepseek/deepseek-v4.1-flash-1017` with `openrouter`. |
| `SIGNET_BENCH_DREAMING_ENDPOINT` | Endpoint for `openai-compatible`. |
| `SIGNET_BENCH_DREAMING_API_KEY` | Defaults to `ZAI_API_KEY`, or `OPENROUTER_API_KEY` with `openrouter`. |
| `SIGNET_BENCH_DREAMING_CONCURRENCY` | Concurrent passes, 1 to 256, default 6. |
| `SIGNET_BENCH_DREAMING_WAIT_SECS` | Longest wait for Dreaming to finish, default 720. Raise it for larger runs. |
| `SIGNET_BENCH_DREAMING_POLL_SECS` | Status poll interval, 1 to 5, default 1. |
| `SIGNET_BENCH_EMBEDDING_WAIT_SECS` | Longest wait for new memories to be embedded, default 1800. |
| `SIGNET_BENCH_DREAMING_CODEMODE` | `1` or `0` sets `memory.dreaming.codemode`. |
| `SIGNET_BENCH_DREAMING_MAX_OUTPUT_TOKENS` | 1000 to 1000000. Sets `memory.dreaming.maxOutputTokens`. |
| `SIGNET_BENCH_DREAMING_TIMEOUT_MS` | 30000 to 1800000. Sets `memory.dreaming.timeout`. |
| `SIGNET_BENCH_DREAMING_CONTEXT_WINDOW` | 8192 to 2000000. Sets the model's `contextWindow`. |
| `SIGNET_BENCH_DREAMING_THINKING` | JSON object with a `format`. Sets the inference target's `thinking`. |
| `SIGNET_BENCH_DREAMING_OPENROUTER` | JSON object with `reasoning` and `provider`. Sets the inference target's `openrouter` options. |
| `SIGNET_BENCH_DREAMING_POLICIES_FILE` | JSON file mapping `hygiene`, `content`, or `combined` to policy text. Sets `memory.dreaming.policies`. |

### MemoryBench

| Variable | Effect |
|----------|--------|
| `MEMORYBENCH_EXTRACTION_MODEL` | Harness-side extraction model, default `gpt-4o`. |
| `MEMORYBENCH_EXTRACTION_MAX_TOKENS` | Output limit for `filesystem` and `rag` extraction, default 1200. |
| `MEMORYBENCH_STRUCTURED_EXTRACTION_MAX_TOKENS` | Output limit for `rules` extraction, default 1800. |
| `MEMORYBENCH_STRUCTURED_EXTRACTION_CONTENT_CHARS` | Session characters sent to `rules` extraction, default 18000. |
| `MEMORYBENCH_SESSION_CONCURRENCY` | Sessions of one question ingested at once, 1 to 16, default 1. |
| `MEMORYBENCH_OPENROUTER_MODELS` | Per-model [OpenRouter](#openrouter) settings. |
| `MEMORYBENCH_LOCAL_MAX_TOKENS` | Output limit for `local:` models, default 16000. |
| `MEMORYBENCH_LOCAL_REASONING_EFFORT` | Reasoning effort for `local:` models. |
| `MEMORYBENCH_LOCAL_THINKING_BUDGET` | Thinking token budget for `local:` models. |
| `LOCAL_LLM_BASE_URL`, `LOCAL_LLM_API_KEY` | Server for `local:` models, default `http://127.0.0.1:8000/v1` and `local`. |
| `ZAI_API_KEY`, `ZAI_BASE_URL` | Z.ai; the URL defaults to `https://open.bigmodel.cn/api/coding/paas/v4`. |
| `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL` | OpenRouter; the URL defaults to `https://openrouter.ai/api/v1`. |
| `OPENROUTER_HTTP_REFERER`, `OPENROUTER_APP_NAME` | OpenRouter attribution headers. |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | OpenAI, or an OpenAI-compatible server. |
| `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY` | Anthropic and Google. |
| `SUPERMEMORY_API_KEY`, `SUPERMEMORY_BASE_URL` | Supermemory; the URL defaults to `https://api.supermemory.ai`. |
| `MEM0_API_KEY`, `ZEP_API_KEY` | Mem0 and Zep. |
