import { expect, test } from "bun:test";
import { domainCall, open, type DomainScope } from "@signet/core-binding";

const now = "2026-12-27T00:00:00.000Z";
const expiresAt = "2026-12-27T00:01:00.000Z";
const scope: DomainScope = { agentId: "worker-agent", project: "project-a", compartmentId: null, sessionKey: null };
const principal = { kind: "local" } as const;
const target = { kind: "agent", scope } as const;
const head = { now, deadlineMs: 1_000 };

test("expired prospective hint leases cannot settle after reallocation", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'isolated',?,?)").run(
			scope.agentId,
			scope.agentId,
			now,
			now,
		);
		db.prepare(
			"INSERT INTO memories(id,type,content,agent_id,project,created_at,updated_at,visibility) VALUES ('memory','fact','fact to index',?,?,?,?,'private')",
		).run(scope.agentId, scope.project, now, now);
		const enqueue = {
			...head,
			requestId: "enqueue",
			actor: { kind: "principal", principal } as const,
			target,
			input: { memory: { id: "memory", version: 1 }, attemptCap: 3 },
		};
		const job = domainCall(handle, "job.enqueueHints", enqueue);
		expect(domainCall(handle, "job.enqueueHints", enqueue)).toEqual(job);
		const scheduler = { kind: "scheduler" } as const;
		const lease = domainCall(handle, "job.leaseHints", {
			...head,
			requestId: "lease-1",
			target,
			actor: scheduler,
			input: { lease: { token: "one", expiresAt } },
		});
		if (!lease) throw new Error("expected first lease");
		const later = "2026-12-27T00:02:00.000Z";
		expect(
			domainCall(handle, "job.recoverHints", {
				...head,
				now: later,
				requestId: "recover",
				target,
				actor: scheduler,
				input: { page: { limit: 1, cursor: null } },
			}).changed,
		).toBe(1);
		const replacement = domainCall(handle, "job.leaseHints", {
			...head,
			now: later,
			requestId: "lease-2",
			target,
			actor: scheduler,
			input: { lease: { token: "two", expiresAt: "2026-12-27T00:03:00.000Z" } },
		});
		if (!replacement) throw new Error("expected replacement lease");
		const settlement = {
			...head,
			now: later,
			requestId: "settle",
			target,
			actor: { kind: "continuation", continuation: { kind: "hints", lease: replacement.lease } } as const,
			input: { hints: ["What fact should I remember?"] },
		};
		expect(() =>
			domainCall(handle, "job.settleHints", {
				...settlement,
				actor: { kind: "continuation", continuation: { kind: "hints", lease: lease.lease } },
			}),
		).toThrow();
		expect(db.prepare("SELECT hint FROM memory_hints").all()).toEqual([]);
		const result = domainCall(handle, "job.settleHints", settlement);
		expect(result.status).toBe("completed");
		expect(domainCall(handle, "job.settleHints", settlement)).toEqual(result);
		expect(db.prepare("SELECT hint, agent_id FROM memory_hints").all()).toEqual([
			{ hint: "What fact should I remember?", agent_id: scope.agentId },
		]);
	} finally {
		handle.close();
	}
});

for (const cap of [1, 2, 3]) {
	test(`document admission and settlement honor the persisted attempt cap ${cap}`, () => {
		const handle = open(":memory:", { now, networkFilesystem: false });
		try {
			const db = handle.connection();
			db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'isolated',?,?)").run(
				scope.agentId,
				scope.agentId,
				now,
				now,
			);
			const admission = {
				...head,
				requestId: "admit",
				target,
				actor: { kind: "principal", principal } as const,
				input: {
					input: {
						id: "doc",
						source: { sourceType: "text", url: null, content: "stored text" } as const,
						title: null,
						connectorId: null,
						contentType: "text/plain",
						metadataJson: null,
						author: { userId: null, credential: "local" },
						writeScope: { agentId: scope.agentId, sessionKey: null, sourceId: "doc" },
						scope: {
							principal,
							now,
							requestedReach: { kind: "own", agentId: scope.agentId } as const,
							projects: ["project-a"],
						},
						attemptCap: cap,
					},
				},
			};
			const admitted = domainCall(handle, "job.admitDocument", admission);
			expect(admitted).toMatchObject({ id: "doc", status: "queued", deduplicated: false });
			expect(domainCall(handle, "job.admitDocument", admission)).toEqual(admitted);
			expect(db.prepare("SELECT max_attempts FROM memory_jobs").get()).toEqual({ max_attempts: cap });

			for (let i = 1; i <= cap; i++) {
				const request = {
					...head,
					requestId: `lease-${i}`,
					target,
					actor: { kind: "scheduler" } as const,
					input: { lease: { token: `token-${i}`, expiresAt }, maxAttempts: 1 },
				};
				const granted = domainCall(handle, "job.leaseDocument", request);
				expect(granted).toMatchObject({ attempts: i, attemptCap: cap, scope });
				if (!granted) throw new Error("expected eligible document to be leased");
				expect(domainCall(handle, "job.leaseDocument", request)).toEqual(granted);
				const settle = {
					...head,
					requestId: `fail-${i}`,
					target,
					actor: { kind: "continuation", continuation: { kind: "document", lease: granted.lease } } as const,
					input: { outcome: { kind: "failed", reason: "Empty content", permanent: false } as const },
				};
				expect(() =>
					domainCall(handle, "job.settleDocument", {
						...settle,
						target: { ...target, scope: { ...scope, project: "wrong" } },
					}),
				).toThrow();
				const result = domainCall(handle, "job.settleDocument", settle);
				expect(result.status).toBe(i === cap ? "dead" : "pending");
				expect(domainCall(handle, "job.settleDocument", settle)).toEqual(result);
			}
			expect(db.prepare("SELECT attempts, status FROM memory_jobs").get()).toEqual({ attempts: cap, status: "dead" });
		} finally {
			handle.close();
		}
	});
}
