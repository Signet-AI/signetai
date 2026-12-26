import type { Context } from "hono";

const pendingReads = new Map([
	["fts_shard_repair_pending", { error: "Keyword index repair pending", retryable: true }],
	["classification_pending", { error: "Classification labels are changing", retryable: true }],
	[
		"classification_failed",
		{
			error:
				"A classification job failed. A compliance officer must run `signet classification cancel <job-id>` to retry or undo it; `signet org jobs` lists failed jobs.",
			retryable: false,
		},
	],
]);

export function readPendingResponse(error: unknown, context: Context): Response | undefined {
	if (!(error instanceof Error)) return undefined;
	const pending = pendingReads.get(error.message);
	if (pending === undefined) return undefined;
	if (pending.retryable) context.header("Retry-After", "1");
	return context.json({ ...pending, reason: error.message, results: [] }, 503);
}
