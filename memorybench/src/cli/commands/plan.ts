import { createBenchmark } from "../../benchmarks"
import { CheckpointManager } from "../../orchestrator/checkpoint"
import { filterQuestionsByType, resolveTargetQuestionIds } from "../../orchestrator/selection"
import { EXTRACTION_MODEL } from "../../prompts/extraction"
import { modelEndpoint } from "../../utils/llm"
import { getModelConfig, type ModelConfig } from "../../utils/models"
import { printableUrl } from "../../utils/url"
import { resolveRunIntent } from "../intent"
import { parseIngestArgs } from "./ingest"
import { parseRunArgs } from "./run"

const HARNESS_EXTRACTION_PROVIDERS = new Set(["signet", "filesystem", "rag"])

function describeModel({ id, provider }: ModelConfig) {
  return { model: id, provider, endpoint: printableUrl(modelEndpoint(provider)) }
}

export async function planCommand(args: string[]): Promise<void> {
  const [command, ...rest] = args
  if (command !== "run" && command !== "ingest") throw new Error("plan takes run or ingest")
  const parsed = command === "run" ? parseRunArgs(rest) : parseIngestArgs(rest)
  if (!parsed) throw new Error(`plan needs complete ${command} arguments`)
  const resolved = resolveRunIntent(command, parsed, new CheckpointManager().load(parsed.runId))
  if ("error" in resolved) throw new Error(resolved.error)
  const { intent, resumed } = resolved
  const { phases, provider } = intent

  let mode: string = intent.questionIds ? "ids" : (intent.sampling?.mode ?? "full")
  let count: number | null = intent.questionIds?.length ?? null
  if (resumed) {
    mode = "resume"
    count = resumed.targetQuestionIds ? new Set(resumed.targetQuestionIds).size : null
  } else if (count === null) {
    const benchmark = createBenchmark(intent.benchmark)
    if (benchmark.hasLocalData?.(intent.benchmarkConfig)) {
      await benchmark.load(intent.benchmarkConfig)
      const questions = filterQuestionsByType(benchmark.getQuestions(), intent.questionTypes)
      count = (resolveTargetQuestionIds(questions, intent) ?? questions).length
    }
  }

  console.log(
    JSON.stringify({
      runId: intent.runId,
      provider,
      benchmark: intent.benchmark,
      questions: { mode, count },
      ...(phases.includes("ingest") && HARNESS_EXTRACTION_PROVIDERS.has(provider)
        ? { extraction: describeModel(EXTRACTION_MODEL) }
        : {}),
      ...(phases.includes("answer")
        ? { answering: describeModel(getModelConfig(intent.answeringModel)) }
        : {}),
      ...(phases.includes("evaluate")
        ? { judge: describeModel(getModelConfig(intent.judgeModel)) }
        : {}),
    })
  )
}
