import { deleteSessionTranscript, type TranscriptDeleteInput, type TranscriptDeleteResult } from "./lifecycle";

type TranscriptPurgeResult = Extract<TranscriptDeleteResult, { readonly status: "complete" | "pending" }>;

const MAX_CONTINUATIONS = 64;
const CONTINUATION_DELAY_MS = 50;

export async function purgeSessionTranscript(
	input: Pick<TranscriptDeleteInput, "agentId" | "sessionKey" | "changedBy" | "project" | "generation">,
	deadline: number,
): Promise<TranscriptPurgeResult | null> {
	for (let continuation = 0; continuation < MAX_CONTINUATIONS && Date.now() < deadline; continuation++) {
		const removed = await deleteSessionTranscript(
			{ ...input, hard: true },
			AbortSignal.timeout(Math.max(1, deadline - Date.now())),
		);
		if (removed.status === "complete") return removed;
		if (removed.status !== "pending") return null;
		await new Promise<void>((resolve) => setTimeout(resolve, CONTINUATION_DELAY_MS));
	}
	return null;
}
