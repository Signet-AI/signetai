import type { Context } from "hono";

const pendingReads = new Map([
	["fts_shard_repair_pending", "Keyword index repair pending"],
	["classification_pending", "Classification labels are changing"],
]);

export function readPendingResponse(error: unknown, context: Context): Response | undefined {
	if (!(error instanceof Error)) return undefined;
	const message = pendingReads.get(error.message);
	if (message === undefined) return undefined;
	context.header("Retry-After", "1");
	return context.json({ error: message, reason: error.message, retryable: true, results: [] }, 503);
}
