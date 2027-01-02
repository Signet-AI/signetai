import { deleteSessionTranscript, type TranscriptDeleteInput } from "./lifecycle";

const MAX_BLOCKED_ATTEMPTS = 64;
const CONTINUATION_DELAY_MS = 50;

export async function purgeSessionTranscript(
	input: Pick<
		TranscriptDeleteInput,
		"agentId" | "sessionKey" | "generation" | "project" | "changedBy" | "principal" | "purge"
	>,
	deadline: number,
): Promise<boolean> {
	for (let blocked = 0; blocked < MAX_BLOCKED_ATTEMPTS && Date.now() < deadline; ) {
		const removed = await deleteSessionTranscript(
			{ ...input, hard: true },
			AbortSignal.timeout(Math.max(1, deadline - Date.now())),
		);
		if (removed.status === "complete") return true;
		if (removed.status !== "pending") return false;
		if (!removed.pendingReason) continue;
		blocked++;
		await new Promise<void>((resolve) => setTimeout(resolve, CONTINUATION_DELAY_MS));
	}
	return false;
}
