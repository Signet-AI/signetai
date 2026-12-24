import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import * as providers from "../providers"
import { FilesystemProvider } from "../providers/filesystem"
import { logger } from "../utils/logger"
import { CheckpointManager, orchestrator } from "."

test("a resumed run reports a repeated stored target once", async () => {
  const cwd = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), "resume-targets-"))
  const provider = new FilesystemProvider()
  spyOn(provider, "initialize").mockResolvedValue(undefined)
  const ingest = spyOn(provider, "ingest").mockResolvedValue({ documentIds: [] })
  spyOn(provider, "awaitIndexing").mockResolvedValue(undefined)
  const create = spyOn(providers, "createProvider").mockReturnValue(provider)
  const info = spyOn(logger, "info")

  try {
    process.chdir(dir)
    writeFileSync(
      "longmemeval_s_cleaned.json",
      JSON.stringify(
        ["q1", "q2"].map((id) => ({
          question_id: id,
          question_type: "multi-session",
          question: "?",
          answer: "!",
          haystack_dates: ["2023/01/01 (Sun) 10:00"],
          haystack_session_ids: ["s"],
          haystack_sessions: [[{ role: "user", content: "x" }]],
          answer_session_ids: [],
        }))
      )
    )
    const manager = new CheckpointManager()
    const benchmarkConfig = { dataPath: "." }
    const checkpoint = manager.create("run", "filesystem", "longmemeval", "gpt-4o", "gpt-4o", {
      benchmarkConfig,
      targetQuestionIds: ["q1", "q2", "q1"],
    })
    for (const id of ["q1", "q2"]) {
      manager.initQuestion(checkpoint, id, id, { question: "?", groundTruth: "!", questionType: "multi-session" })
    }
    await manager.flush("run")

    await orchestrator.run({
      provider: "filesystem",
      benchmark: "longmemeval",
      judgeModel: "gpt-4o",
      runId: "run",
      phases: ["ingest", "indexing"],
    })

    expect(info.mock.calls.map(([line]) => line)).toContain("Resuming from checkpoint: 0/2 ingested, 0/2 evaluated")
    expect(ingest).toHaveBeenCalledTimes(2)
  } finally {
    process.chdir(cwd)
    create.mockRestore()
    info.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  }
})
