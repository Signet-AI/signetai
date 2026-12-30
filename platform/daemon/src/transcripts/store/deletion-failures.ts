import { logger } from "../../runtime/logging/logger";

const logged = new Set<string>();
let failing = new Set<string>();
let seen = new Set<string>();

export function recordDeletionFailure(agentId: string, sessionKey: string, error: unknown): void {
	const id = JSON.stringify([agentId, sessionKey]);
	seen.add(id);
	failing.add(id);
	if (logged.has(id)) return;
	logged.add(id);
	logger.warn("transcripts", "Transcript deletion could not resume", {
		agentId,
		sessionKey,
		error: error instanceof Error ? error.message : String(error),
	});
}

export function finishDeletionPass(): void {
	failing = seen;
	seen = new Set();
}

export function countDeletionFailures(agentId: string | null): number {
	if (agentId === null) return failing.size;
	return [...failing].filter((id) => id.startsWith(`${JSON.stringify([agentId]).slice(0, -1)},`)).length;
}
