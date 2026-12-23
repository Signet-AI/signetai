import { createBenchmark } from "../../benchmarks"
import { CheckpointManager } from "../../orchestrator/checkpoint"
import { filterQuestionsByType, resolveTargetQuestionIds } from "../../orchestrator/selection"
import type { BenchmarkName } from "../../types/benchmark"
import { PHASE_ORDER, getPhasesFromPhase } from "../../types/checkpoint"
import { modelEndpoint } from "../../utils/llm"
import { DEFAULT_ANSWERING_MODEL, getModelConfig, type ModelProvider } from "../../utils/models"
import { samplingFromArgs } from "../args"
import { parseIngestArgs } from "./ingest"
import { parseRunArgs } from "./run"

const HARNESS_EXTRACTION_PROVIDERS = new Set(["signet", "filesystem", "rag"])

interface PlannedModel {
  model: string
  provider: ModelProvider
  endpoint: string
}

function describeModel(alias: string): PlannedModel {
  const { id, provider } = getModelConfig(alias)
  return { model: id, provider, endpoint: modelEndpoint(provider) }
}

export async function planCommand(args: string[]): Promise<void> {
  const [command, ...rest] = args
  const run = command === "run" ? parseRunArgs(rest) : null
  const parsed = run ?? (command === "ingest" ? parseIngestArgs(rest) : null)
  if (!parsed) throw new Error("plan takes a run or ingest command with its arguments")

  const checkpoints = new CheckpointManager()
  const checkpoint =
    !parsed.force && checkpoints.exists(parsed.runId) ? checkpoints.load(parsed.runId) : null
  const provider = checkpoint?.provider ?? parsed.provider
  const benchmarkName = checkpoint?.benchmark ?? parsed.benchmark
  const sampling = samplingFromArgs(parsed)
  const phases = run?.fromPhase
    ? getPhasesFromPhase(run.fromPhase)
    : command === "ingest"
      ? PHASE_ORDER.slice(0, 2)
      : PHASE_ORDER

  let mode: string = parsed.questionIds ? "ids" : (sampling?.mode ?? "full")
  let count: number | null = parsed.questionIds?.length ?? null
  if (checkpoint || !benchmarkName) {
    mode = "resume"
    count = checkpoint?.targetQuestionIds?.length ?? null
  } else if (count === null) {
    const benchmark = createBenchmark(benchmarkName as BenchmarkName)
    if (benchmark.hasLocalData?.(parsed.benchmarkConfig)) {
      await benchmark.load(parsed.benchmarkConfig)
      const questions = filterQuestionsByType(benchmark.getQuestions(), parsed.questionTypes)
      count = (resolveTargetQuestionIds(questions, { sampling }) ?? questions).length
    }
  }

  const judge = run?.judgeModel ?? checkpoint?.judge ?? (provider && "gpt-4o")
  const answering =
    run?.answeringModel ?? checkpoint?.answeringModel ?? (provider && DEFAULT_ANSWERING_MODEL)
  console.log(
    JSON.stringify({
      runId: parsed.runId,
      provider: provider ?? null,
      benchmark: benchmarkName ?? null,
      questions: { mode, count },
      ...(phases.includes("ingest") && HARNESS_EXTRACTION_PROVIDERS.has(provider ?? "")
        ? { extraction: describeModel(process.env.MEMORYBENCH_EXTRACTION_MODEL || "gpt-4o") }
        : {}),
      ...(run && phases.includes("answer") && answering
        ? { answering: describeModel(answering) }
        : {}),
      ...(run && phases.includes("evaluate") && judge ? { judge: describeModel(judge) } : {}),
    })
  )
}
