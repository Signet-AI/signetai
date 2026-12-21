# Source structure

```
src/
├── benchmarks/      # Dataset adapters: LoCoMo, LongMemEval, ConvoMem, BEAM, dreaming-scenarios
├── providers/       # Memory providers: Supermemory, Mem0, Zep, filesystem, rag, Signet
├── judges/          # ModelJudge, one judge for every model
├── orchestrator/    # Pipeline execution and checkpointing
│   └── phases/      # ingest, indexing, search, answer, evaluate, report, retrieval metrics
├── prompts/         # Default judge prompts and harness-side extraction prompts
├── types/           # TypeScript interfaces
├── cli/             # CLI commands and argument parsing
├── server/          # Web UI API server
└── utils/           # Config, model aliases, LLM client, token counting, logging
```

## Key files

| File | Purpose |
|------|---------|
| `index.ts` | CLI entry point |
| `types/provider.ts` | `Provider` interface and `ProviderName` |
| `types/benchmark.ts` | `Benchmark` interface and `BenchmarkName` |
| `types/judge.ts` | `Judge` interface |
| `types/unified.ts` | Shared data and report types (`UnifiedSession`, `UnifiedQuestion`, `BenchmarkResult`) |
| `types/prompts.ts` | Provider prompt overrides |
| `utils/models.ts` | Model aliases, `openrouter:` and `local:` prefixes, pricing |
| `utils/llm.ts` | Shared model client and usage accounting |
| `utils/config.ts` | Credentials and base URLs from the environment |
| `prompts/defaults.ts` | Default judge prompts by question type |
| `prompts/extraction.ts` | Harness-side extraction (`MEMORYBENCH_EXTRACTION_MODEL`) |
| `orchestrator/phases/report.ts` | `report.json` assembly |

Usage and report fields are documented in
[Benchmarks](https://docs.signetai.sh/benchmarking/).
