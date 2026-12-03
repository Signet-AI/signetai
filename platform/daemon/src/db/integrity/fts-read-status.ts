import type { Context } from "hono";

export function ftsRepairPendingResponse(error: unknown, context: Context): Response | undefined {
	if (!(error instanceof Error) || error.message !== "fts_shard_repair_pending") return undefined;
	context.header("Retry-After", "1");
	return context.json(
		{
			error: "Keyword index repair pending",
			reason: "fts_shard_repair_pending",
			retryable: true,
			results: [],
		},
		503,
	);
}
