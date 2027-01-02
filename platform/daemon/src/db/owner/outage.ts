import { isDbOwnerUnavailable } from "./client";

const RETRY_MAX_MS = 5_000;
const OWNER_LOST_CODES: ReadonlySet<string> = new Set([
	"STALE_EPOCH",
	"DB_OWNER_CLOSED",
	"DB_OWNER_WRITES_BLOCKED",
	"DB_OWNER_WORK_BUDGET",
	"DB_OWNER_MIGRATION_STALLED",
]);

export async function outlastOwnerOutage<Result>(
	run: (retried: boolean) => Promise<Result>,
	limitMs: number,
	shouldStop: () => boolean = () => false,
): Promise<Result> {
	const deadline = Date.now() + limitMs;
	for (let delay = 250, retried = false; ; delay = Math.min(delay * 2, RETRY_MAX_MS), retried = true) {
		const [outcome] = await Promise.allSettled([run(retried)]);
		if (outcome.status === "fulfilled") return outcome.value;
		const error: unknown = outcome.reason;
		if (
			!isDbOwnerUnavailable(error) ||
			OWNER_LOST_CODES.has(String(error.code)) ||
			shouldStop() ||
			Date.now() + delay >= deadline
		)
			throw error;
		await new Promise<void>((resolve) => setTimeout(resolve, delay));
	}
}
