import type { SamplingConfig } from "../types/checkpoint"

function selectQuestionsBySampling(
  allQuestions: { questionId: string; questionType: string }[],
  sampling: SamplingConfig
): string[] {
  if (sampling.mode === "full") {
    return allQuestions.map((q) => q.questionId)
  }

  if (sampling.mode === "limit" && sampling.limit) {
    return allQuestions.slice(0, sampling.limit).map((q) => q.questionId)
  }

  if (sampling.mode === "sample" && sampling.perCategory) {
    const byType: Record<string, { questionId: string; questionType: string }[]> = {}
    for (const q of allQuestions) {
      if (!byType[q.questionType]) byType[q.questionType] = []
      byType[q.questionType].push(q)
    }

    const selected: string[] = []
    for (const questions of Object.values(byType)) {
      if (sampling.sampleType === "random") {
        const shuffled = [...questions].sort(() => Math.random() - 0.5)
        selected.push(...shuffled.slice(0, sampling.perCategory).map((q) => q.questionId))
      } else {
        selected.push(...questions.slice(0, sampling.perCategory).map((q) => q.questionId))
      }
    }
    return selected
  }

  return allQuestions.map((q) => q.questionId)
}

export function filterQuestionsByType<T extends { questionType: string }>(
  questions: T[],
  questionTypes?: string[]
): T[] {
  if (!questionTypes || questionTypes.length === 0) return questions

  const filters = questionTypes.map((type) => type.toLowerCase())
  return questions.filter((question) => {
    const type = question.questionType.toLowerCase()
    return filters.some((filter) => type === filter || type.includes(filter))
  })
}

export function resolveTargetQuestionIds(
  allQuestions: { questionId: string; questionType: string }[],
  {
    questionIds,
    sampling,
    limit,
  }: { questionIds?: string[]; sampling?: SamplingConfig; limit?: number }
): string[] | undefined {
  if (questionIds && questionIds.length > 0) return questionIds
  if (sampling) return selectQuestionsBySampling(allQuestions, sampling)
  if (limit) return allQuestions.slice(0, limit).map((q) => q.questionId)
  return undefined
}
