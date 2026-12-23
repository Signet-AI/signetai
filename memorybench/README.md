# MemoryBench

MemoryBench is the benchmark harness for memory and context systems in the
Signet repo. It loads a benchmark dataset, ingests each question's sessions
into a memory provider, searches the provider, generates an answer, scores it
with a judge model, and writes a report. Signet is one provider; Supermemory,
Mem0, Zep, and two local baselines (`filesystem`, `rag`) are others.

Usage, profiles, models, environment variables, and report fields are
documented in [Benchmarks](https://docs.signetai.sh/benchmarking/). This
README only orients you in the package.

## Run it

To benchmark Signet, use the repo wrapper from the repository root. It starts
an isolated Signet daemon and runs MemoryBench against it:

```bash
bun run bench -- --dry-run
bun run bench
```

To run another provider, call the CLI from this directory:

```bash
bun install
bun run src/index.ts help
bun run src/index.ts run -p mem0 -b locomo -j gpt-4o -r my-test
```

Put credentials in `memorybench/.env` (ignored by Git) or the environment. The
wrapper and the CLI both read `.env` here. See
[Standalone MemoryBench CLI](https://docs.signetai.sh/benchmarking/#standalone-memorybench-cli)
for commands and options.

## Pipeline

```
1. INGEST    Load benchmark sessions, push them to the provider
2. INDEX     Wait for the provider to finish indexing
3. SEARCH    Query the provider for each question
4. ANSWER    Build the prompt and generate an answer
5. EVALUATE  Score the answer with the judge
6. REPORT    Aggregate scores, latency, tokens, and usage
```

Each phase checkpoints to `data/runs/<run id>/checkpoint.json`. Rerunning the
same run id continues it; `--force` starts over; `-f <phase>` runs that phase and
the ones after it but skips questions already completed in them.

## Layout

| Path | Contents |
|------|----------|
| `src/` | Harness source. See [src/README.md](src/README.md). |
| `config/autoresearch/` | Fixed LongMemEval canary question list |
| `config/dreaming-gate/` | Synthetic `dreaming-scenarios` corpus |
| `ui/` | Web UI started by `serve` |
| `framework.md` | Upstream architecture notes; they predate the Signet providers |
| `data/` | Downloaded datasets, run checkpoints, and reports (ignored by Git) |

## Extending

| Component | Guide |
|-----------|-------|
| Add a provider | [src/providers/README.md](src/providers/README.md) |
| Add a benchmark | [src/benchmarks/README.md](src/benchmarks/README.md) |
| Add a judge model | [src/judges/README.md](src/judges/README.md) |

## License

MIT
