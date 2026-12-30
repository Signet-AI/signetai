import { expect, test } from "bun:test";
import { domainCall, domainParentCall, open, type DomainWriteHeader } from "@signet/core-binding";

test("a purge of a legacy-removed identity can reach its transcript owner", () => {
	const now = "2026-12-28T00:00:00.000Z";
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		const agentId = "legacy-removed";
		const sessionKey = "legacy-session";
		const scope = { agentId, project: null, compartmentId: null, sessionKey: null };
		const header: DomainWriteHeader = {
			now,
			requestId: "archive",
			deadlineMs: 5000,
			actor: { kind: "principal", principal: { kind: "local" } },
			target: { kind: "agent", scope },
		};
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(agentId, now);
		db.prepare("INSERT INTO session_transcripts(session_key,agent_id,content,created_at) VALUES (?,?,'fixture',?)").run(
			sessionKey,
			agentId,
			now,
		);
		domainCall(core, "agent.archiveAndRemove", { ...header, input: { changedBy: "fixture" } });
		const jobId = "purge-retired-session";
		const begin = domainCall(core, "agent.purgeBegin", {
			...header,
			requestId: "begin",
			input: { jobId, removeRoster: true },
		});
		const generation = begin.generation;
		const page = (requestId: string) =>
			domainCall(core, "agent.purgeNext", {
				...header,
				requestId,
				actor: { kind: "scheduler" },
				input: { jobId, generation, page: { cursor: null, limit: 16 } },
			});
		expect(page("transcripts").phase).toBe("transcripts");
		db.prepare("UPDATE agent_purge_progress SET cursor=? WHERE agent_id=? AND job_id=?").run(
			sessionKey,
			agentId,
			jobId,
		);
		const detach = (key: string, attempt: number) =>
			db.transaction(() =>
				domainParentCall(
					db,
					"lineage.detachTranscript",
					{
						...header,
						requestId: `transcript-${key}-${attempt}`,
						actor: { kind: "scheduler" },
						target: { kind: "agent", scope: { ...scope, sessionKey: key } },
					},
					{
						sessionKey: key,
						generation: 1,
						changedBy: "fixture",
						purge: { kind: "agentPurge", jobId, generation: attempt },
						admitHard: true,
						page: { cursor: null, limit: 1 },
					},
				),
			)();
		expect(() => detach("another-session", generation)).toThrow();
		expect(() => detach(sessionKey, generation + 1)).toThrow();
		expect(detach(sessionKey, generation)).toMatchObject({ complete: true });
		expect(db.prepare("SELECT 1 FROM agents WHERE id=?").get(agentId)).toBeNull();
	} finally {
		core.close();
	}
});
