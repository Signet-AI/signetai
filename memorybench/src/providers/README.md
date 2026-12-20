# Providers

Memory provider integrations. Each provider implements the `Provider`
interface in `src/types/provider.ts`.

## Interface

```typescript
interface Provider {
    name: string
    prompts?: ProviderPrompts
    concurrency?: ConcurrencyConfig
    initialize(config: ProviderConfig): Promise<void>
    ingest(sessions: UnifiedSession[], options: IngestOptions): Promise<IngestResult>
    finalizeIngest?(options: FinalizeIngestOptions): Promise<void>
    awaitIndexing(
        result: IngestResult,
        containerTag: string,
        onProgress?: IndexingProgressCallback
    ): Promise<void>
    search(query: string, options: SearchOptions): Promise<unknown[]>
    clear(containerTag: string): Promise<void>
    getIngestUsage?(): IngestUsage
    classifyResult?(result: unknown): RecallEvidenceKind
    classifyRecallSource?(result: unknown): RecallSourceKind
    recallTranscriptEvidenceLimit?(): Promise<RecallTranscriptEvidenceLimit | undefined>
}
```

## Adding a provider

1. Create `src/providers/myprovider/index.ts`
2. Implement the `Provider` interface
3. Register it in `src/providers/index.ts`
4. Add it to the `ProviderName` type in `src/types/provider.ts`
5. Add its credentials to `getProviderConfig()` in `src/utils/config.ts`

Required members:

- `initialize()`: set up the client from `ProviderConfig` (API key, base URL).
- `ingest()`: return `{ documentIds, taskIds?, taskAgentIds? }`.
- `awaitIndexing()`: wait until ingested data is searchable.
- `search()`: return results in the provider's own format. The search phase
  passes `containerTag`, `limit: 10` (or the benchmark protocol's Top-K),
  `threshold: 0.3`, and `questionDate`. Honor them so results stay comparable
  across providers.
- `clear()`: delete data for a container tag.

Optional members:

- `concurrency`: default per-phase concurrency for this provider.
- `finalizeIngest()`: runs once after every question is ingested. The
  `signet-dreaming` provider drains Dreaming here.
- `getIngestUsage()`: token usage for harness-side extraction, reported as
  `usage.extraction`.
- `classifyResult()`: marks results as raw evidence or derived memory. When a
  provider returns raw evidence, the harness also answers with derived
  memories only and reports `transcriptReliance`.
- `classifyRecallSource()` and `recallTranscriptEvidenceLimit()`: feed the
  `recallSources` report section.

## Custom prompts

Providers can override answer generation and judge prompts with
`ProviderPrompts` (`src/types/prompts.ts`):

```typescript
interface ProviderPrompts {
    answerPrompt?: string | ((question: string, context: unknown[], questionDate?: string) => string)
    judgePrompt?: (question: string, groundTruth: string, hypothesis: string) => { default: string, [type: string]: string }
}
```

- `answerPrompt` turns the provider's raw search results into the answer
  prompt.
- `judgePrompt` returns prompts keyed by question type and must include
  `default`. Without it, the built-in prompts in `src/prompts/defaults.ts`
  apply.

Example: `src/providers/zep/prompts.ts`.

## Existing providers

| Provider | Backend | Notes |
|----------|---------|-------|
| `supermemory` | `supermemory` SDK | Raw JSON sessions; search asks for summaries and chunks; own answer prompt. `SUPERMEMORY_BASE_URL` points it at a self-hosted server. |
| `mem0` | `mem0ai` SDK | v2 add API, graph disabled |
| `zep` | `@getzep/zep-cloud` SDK | Graph-based, custom answer and judge prompts |
| `filesystem` | Local Markdown files | LLM extraction (`MEMORYBENCH_EXTRACTION_MODEL`), text search |
| `rag` | Local hybrid index | LLM extraction, `text-embedding-3-small` embeddings, BM25 plus vector search |
| `signet` | Signet daemon HTTP API | `rules` profile: structured extraction written with `/api/memory/remember` |
| `signet-dreaming` | Signet daemon HTTP API | `dreaming` profile: transcript capture, then Dreaming |
| `signet-supermemory-parity` | Signet daemon HTTP API | Diagnostic: raw sessions, recall limit 30 |

The Signet providers need `SIGNET_BENCH_DAEMON_URL` (or `SIGNET_BASE_URL`).
The repo wrapper `bun run bench` starts an isolated daemon and sets it. Profiles
and their contracts are documented in
[Benchmarks](https://docs.signetai.sh/benchmarking/#profiles).
