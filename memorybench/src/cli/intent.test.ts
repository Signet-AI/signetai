import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { orchestrator } from "../orchestrator"
import { ingestCommand } from "./commands/ingest"
import { planCommand } from "./commands/plan"
import { runCommand } from "./commands/run"

const cwd = process.cwd()
let root = ""

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bench-intent-"))
  mkdirSync(join(root, "data/runs/old"), { recursive: true })
  writeFileSync(
    join(root, "data/runs/old/checkpoint.json"),
    JSON.stringify({
      runId: "old",
      provider: "signet",
      benchmark: "longmemeval",
      judge: "glm-5.3-flash",
      answeringModel: "glm-5.3-flash",
      targetQuestionIds: ["q1"],
      questions: {},
    })
  )
  process.chdir(root)
})

afterEach(() => {
  process.chdir(cwd)
  rmSync(root, { recursive: true, force: true })
})

test.each([
  ["--force takes nothing from the old checkpoint", ["--force"], "gpt-4o"],
  ["a resume takes the checkpoint models", [], "glm-5.3-flash"],
])("%s, in the run and in its plan", async (_name, flags, model) => {
  const args = ["-r", "old", "-p", "signet", "-b", "longmemeval", ...flags]
  const run = spyOn(orchestrator, "run").mockResolvedValue(undefined)
  const printed = spyOn(console, "log").mockImplementation(() => {})

  try {
    await runCommand(args)
    const executed = run.mock.calls[0]?.[0]
    printed.mockClear()
    await planCommand(["run", ...args])
    const plan = JSON.parse(String(printed.mock.calls.at(-1)?.[0]))

    expect(executed).toMatchObject({ judgeModel: model, answeringModel: model })
    expect([plan.judge.model, plan.answering.model]).toEqual([model, model])
  } finally {
    run.mockRestore()
    printed.mockRestore()
  }
})

test("repeated question ids run once", async () => {
  const run = spyOn(orchestrator, "run").mockResolvedValue(undefined)

  try {
    await runCommand(["-r", "new", "-p", "signet", "-b", "longmemeval", "-q", "q1,q2", "-q", "q1"])

    expect(run.mock.calls[0]?.[0].questionIds).toEqual(["q1", "q2"])
  } finally {
    run.mockRestore()
  }
})

test.each([["run"], ["ingest"]] as const)(
  "%s --force keeps the provider and benchmark of the run",
  async (command) => {
    const run = spyOn(orchestrator, "run").mockResolvedValue(undefined)
    const printed = spyOn(console, "log").mockImplementation(() => {})
    const args = ["-r", "old", "--force"]

    try {
      await (command === "run" ? runCommand : ingestCommand)(args)
      printed.mockClear()
      await planCommand([command, ...args])
      const plan = JSON.parse(String(printed.mock.calls.at(-1)?.[0]))

      const expected = { provider: "signet", benchmark: "longmemeval" }
      expect(run.mock.calls[0]?.[0]).toMatchObject({ ...expected, judgeModel: "gpt-4o" })
      expect(plan).toMatchObject(expected)
    } finally {
      run.mockRestore()
      printed.mockRestore()
    }
  }
)
