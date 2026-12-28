import { expect, test } from "bun:test";
import { type DomainWriteHeader, domainCall, open } from "@signet/core-binding";

const now = "2026-12-27T00:00:00.000Z";
const header = {
	requestId: "retry",
	now,
	deadlineMs: 1_000,
	actor: { kind: "principal", principal: { kind: "local" } },
	target: {
		kind: "agent",
		scope: { agentId: "capture-agent", project: "/repo", compartmentId: null, sessionKey: "session" },
	},
} satisfies DomainWriteHeader;

test("retryDead requires the exact reason and scope before requeuing a dead capture", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO transcript_capture_jobs (
			id, agent_id, harness, project, session_id, session_key, transcript, source_identity,
			status, attempts, max_attempts, error, captured_at, created_at, updated_at
		) VALUES ('job', 'capture-agent', 'codex', '/repo', 'session', 'session', 'evidence', 'source',
			'dead', 3, 3, 'refused', ?, ?, ?)`).run(now, now, now);
		const call = (expectedReason: string, overrides: Partial<DomainWriteHeader> = {}) =>
			domainCall(handle, "capture.retryDead", {
				...header,
				...overrides,
				input: { jobId: "job", expectedReason },
			});
		expect(() => call("refused ")).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		const row = db.prepare(
			"SELECT status, attempts, error, next_attempt_at FROM transcript_capture_jobs WHERE id = 'job'",
		);
		expect(row.get()).toEqual({ status: "dead", attempts: 3, error: "refused", next_attempt_at: null });
		const result = call("refused");
		expect(result).toEqual({ jobId: "job", status: "pending", nextAttemptAt: null, reason: null });
		expect(row.get()).toEqual({ status: "pending", attempts: 0, error: null, next_attempt_at: null });
		expect(call("refused")).toEqual(result);
		expect(() => call("other")).toThrow(expect.objectContaining({ code: "REQUEST_ID_CONFLICT" }));
		expect(() => call("refused", { requestId: "second" })).toThrow(
			expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
		);
		for (const scope of [
			{ ...header.target.scope, agentId: "sibling" },
			{ ...header.target.scope, project: "/other" },
			{ ...header.target.scope, sessionKey: "other" },
		]) {
			expect(() => call("refused", { target: { kind: "agent", scope } })).toThrow(
				expect.objectContaining({ code: "not_found" }),
			);
		}
	} finally {
		handle.close();
	}
});
