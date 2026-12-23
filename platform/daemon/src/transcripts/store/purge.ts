import { deleteSessionTranscript } from "./lifecycle";

const MAX_CONTINUATIONS = 64;
const CONTINUATION_DELAY_MS = 50;

export async function purgeSessionTranscript(
	input: { readonly agentId: string; readonly sessionKey: string; readonly changedBy: string },
	deadline: number,
): Promise<boolean> {
	for (let continuation = 0; continuation < MAX_CONTINUATIONS && Date.now() < deadline; continuation++) {
		const removed = await deleteSessionTranscript(
			{ ...input, hard: true },
			AbortSignal.timeout(Math.max(1, deadline - Date.now())),
		);
		if (removed.status === "complete") return true;
		if (removed.status !== "pending") return false;
		await new Promise<void>((resolve) => setTimeout(resolve, CONTINUATION_DELAY_MS));
	}
	return false;
}
