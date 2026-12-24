import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join, relative } from "path"
import { LongMemEvalBenchmark } from "."

test("an unsplit dataset is planned with the questions the split folder loads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "longmemeval-"))
  const item = (questionId: string, questionType: string) => ({
    question_id: questionId,
    question_type: questionType,
    question: "?",
    answer: "!",
    haystack_dates: [],
    haystack_session_ids: [],
    haystack_sessions: [],
    answer_session_ids: [],
  })
  writeFileSync(
    join(dir, "longmemeval_s_cleaned.json"),
    JSON.stringify([item("a", "multi-session"), item("b", "multi-session"), item("a", "temporal-reasoning")])
  )
  const config = { dataPath: relative(process.cwd(), dir) }
  const planned = new LongMemEvalBenchmark()
  const loaded = new LongMemEvalBenchmark()
  const questions = (benchmark: LongMemEvalBenchmark) =>
    benchmark
      .getQuestions()
      .map((question) => `${question.questionId} ${question.questionType}`)
      .sort()

  try {
    await planned.loadLocal(config)
    await loaded.load(config)

    expect(questions(planned)).toEqual(["a temporal-reasoning", "b multi-session"])
    expect(questions(planned)).toEqual(questions(loaded))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
