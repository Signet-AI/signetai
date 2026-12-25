import { getAvailableBenchmarks } from "../benchmarks"
import type { OrchestratorOptions } from "../orchestrator"
import { getAvailableProviders } from "../providers"
import type { BenchmarkConfig, BenchmarkName } from "../types/benchmark"
import type { PhaseId, RunCheckpoint, SampleType, SamplingConfig } from "../types/checkpoint"
import { PHASE_ORDER, getPhasesFromPhase } from "../types/checkpoint"
import type { ConcurrencyConfig } from "../types/concurrency"
import type { ProviderName } from "../types/provider"
import { DEFAULT_ANSWERING_MODEL } from "../utils/models"

export const DEFAULT_JUDGE_MODEL = "gpt-4o"

export interface IntentArgs {
  provider?: string
  benchmark?: string
  judgeModel?: string
  answeringModel?: string
  runId: string
  limit?: number
  questionIds?: string[]
  questionTypes?: string[]
  sample?: number
  sampleType?: SampleType
  force?: boolean
  fromPhase?: PhaseId
  concurrency?: ConcurrencyConfig
  benchmarkConfig?: BenchmarkConfig
}

export type RunIntent = OrchestratorOptions & {
  answeringModel: string
  phases: PhaseId[]
}

function samplingFromArgs({ sample, sampleType, limit }: IntentArgs): SamplingConfig | undefined {
  if (sample) {
    return { mode: "sample", sampleType: sampleType || "consecutive", perCategory: sample }
  }
  if (limit) return { mode: "limit", limit }
  return undefined
}

export function resolveRunIntent(
  command: "run" | "ingest",
  args: IntentArgs,
  checkpoint: RunCheckpoint | null
): { intent: RunIntent; resumed: RunCheckpoint | null } | { error: string } {
  const resumed = args.force ? null : checkpoint
  if (resumed) {
    for (const field of ["provider", "benchmark"] as const) {
      if (args[field] && args[field] !== resumed[field]) {
        return {
          error: `Run ${args.runId} exists with ${field} ${resumed[field]}, not ${args[field]}`,
        }
      }
    }
  }
  const provider = resumed?.provider ?? args.provider ?? checkpoint?.provider
  const benchmark = resumed?.benchmark ?? args.benchmark ?? checkpoint?.benchmark
  if (!provider || !benchmark) {
    return { error: "New run requires -p/--provider and -b/--benchmark" }
  }
  if (!resumed && !getAvailableProviders().includes(provider as ProviderName)) {
    return { error: `Invalid provider: ${provider}` }
  }
  if (!resumed && !getAvailableBenchmarks().includes(benchmark as BenchmarkName)) {
    return { error: `Invalid benchmark: ${benchmark}` }
  }
  const models = command === "run" ? resumed : null
  return {
    resumed,
    intent: {
      provider: provider as ProviderName,
      benchmark: benchmark as BenchmarkName,
      judgeModel: args.judgeModel || models?.judge || DEFAULT_JUDGE_MODEL,
      answeringModel: args.answeringModel || models?.answeringModel || DEFAULT_ANSWERING_MODEL,
      runId: args.runId,
      questionIds: args.questionIds && [...new Set(args.questionIds)],
      questionTypes: args.questionTypes,
      sampling: samplingFromArgs(args),
      concurrency: args.concurrency,
      benchmarkConfig: args.benchmarkConfig,
      force: args.force,
      phases: args.fromPhase
        ? getPhasesFromPhase(args.fromPhase)
        : command === "ingest"
          ? ["ingest", "indexing"]
          : PHASE_ORDER,
    },
  }
}
