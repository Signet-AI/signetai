import { randomUUID } from "node:crypto";
import type { DomainProgress } from "@signet/core-binding";
import { getDbOwner } from "../../db/owner/runtime";

export async function retireLegacyExtractionJobsAsync(): Promise<number> {
	const owner = await getDbOwner();
	const deadline = performance.now() + 5_000;
	let changed = 0;
	let cursor: string | null = null;
	while (true) {
		const deadlineMs = Math.floor(deadline - performance.now());
		if (deadlineMs <= 0) throw new Error("Legacy extraction retirement deadline exceeded");
		const outcome: DomainProgress = await owner.submit<DomainProgress>(
			{
				kind: "domain",
				ownerKind: "memory_write",
				command: {
					op: "memory.retireLegacyExtraction",
					payload: {
						requestId: randomUUID(),
						now: new Date().toISOString(),
						deadlineMs,
						actor: { kind: "principal", principal: { kind: "local" } },
						target: { kind: "workspace" },
						input: { page: { limit: 128, cursor } },
					},
				},
			},
			{ lane: "write", operation: "memory.retireLegacyExtraction", deadlineMs },
		).result;
		changed += outcome.changed;
		if (outcome.complete) return changed;
		if (outcome.cursor === null || outcome.cursor === cursor)
			throw new Error("Legacy extraction retirement did not advance");
		cursor = outcome.cursor;
	}
}
