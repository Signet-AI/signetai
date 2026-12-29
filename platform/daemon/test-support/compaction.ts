import type { DbOwnerClient } from "../src/db/owner/client";
import type { DomainWriteAuthor, IsolationPrincipal } from "@signet/core-binding";

interface CompactionFixture {
	readonly author: DomainWriteAuthor;
	readonly principal?: IsolationPrincipal;
	readonly agentId: string;
	readonly sessionKey: string | null;
	readonly harness: string;
	readonly project: string | null;
	readonly summary: string;
	readonly summaryId: string;
	readonly now: string;
	readonly capturedAt?: string;
}

export function commitCompactionFixture(owner: DbOwnerClient, fixture: CompactionFixture): Promise<boolean> {
	const {
		agentId,
		sessionKey,
		project,
		now,
		summaryId,
		principal = { kind: "local" },
		author,
		capturedAt,
		harness,
		summary,
	} = fixture;
	const op = "memory.commitCompaction";
	const deadlineMs = 5000;
	return owner.submit<boolean>(
		{
			kind: "domain",
			ownerKind: "session_compaction_summary",
			command: {
				op,
				payload: {
					requestId: summaryId,
					now,
					deadlineMs,
					actor: { kind: "principal", principal },
					target: { kind: "agent", scope: { agentId, sessionKey, project, compartmentId: null } },
					input: { input: { author, capturedAt, harness, summary, summaryId } },
				},
			},
		},
		{ operation: op, lane: "write", deadlineMs },
	).result;
}
