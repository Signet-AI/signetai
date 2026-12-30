import { logger } from "../../runtime/logging/logger";

export interface DeletionFailure {
	readonly agentId: string;
	readonly sessionKey: string;
	readonly reason: string;
}

const REPORTED_FAILURES = 20;
const logged = new Set<string>();
let failing = new Map<string, DeletionFailure>();
let seen = new Map<string, DeletionFailure>();
const identity = (agentId: string, sessionKey: string) => JSON.stringify([agentId, sessionKey]);

export function recordDeletionFailure(agentId: string, sessionKey: string, error: unknown): void {
	const id = identity(agentId, sessionKey);
	const failure = { agentId, sessionKey, reason: error instanceof Error ? error.message : String(error) };
	seen.set(id, failure);
	failing.set(id, failure);
	if (logged.has(id)) return;
	logged.add(id);
	logger.warn("transcripts", "Transcript deletion could not resume", { agentId, sessionKey, error: failure.reason });
}

export function forgetDeletionFailure(agentId: string, sessionKey: string): void {
	const id = identity(agentId, sessionKey);
	seen.delete(id);
	failing.delete(id);
}

export function finishDeletionPass(): void {
	failing = seen;
	seen = new Map();
}

export function reportDeletionFailures(agentId: string | null) {
	const failures = [...failing.values()].filter((failure) => agentId === null || failure.agentId === agentId);
	return { cannotResume: failures.length, failures: failures.slice(0, REPORTED_FAILURES) };
}
