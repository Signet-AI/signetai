import { expect, test } from "bun:test";
import { domainCall, open, type DomainWriteHeader } from "@signet/core-binding";

const now = "2026-12-28T00:00:00.000Z";
const scope = { agentId: "fixture-agent", project: null, compartmentId: null, sessionKey: null };
const header: DomainWriteHeader = {
	now,
	deadlineMs: 5000,
	requestId: "archive",
	actor: { kind: "principal", principal: { kind: "local" } },
	target: { kind: "agent", scope },
};

function purgeToCompletion(core: ReturnType<typeof open>) {
	const jobId = "purge-fixture";
	let progress = domainCall(core, "agent.purgeBegin", {
		...header,
		requestId: "begin",
		input: { jobId, removeRoster: true },
	});
	for (let index = 0; index < 100 && progress.phase !== "complete"; index++) {
		progress = domainCall(core, "agent.purgeNext", {
			...header,
			requestId: `fixture-page-${index}`,
			input: { jobId, generation: progress.generation, page: { limit: 16, cursor: progress.cursor } },
		});
		if (progress.artifacts.length) {
			domainCall(core, "agent.purgeFinish", {
				...header,
				requestId: `fixture-finish-${index}`,
				actor: { kind: "scheduler" },
				input: { jobId, generation: progress.generation, removedArtifacts: progress.artifacts.map(({ key }) => key) },
			});
		}
	}
	expect(progress.phase).toBe("complete");
	return domainCall(core, "agent.purgeStatus", {
		reader: { now, principal: { kind: "local" }, requestedReach: { kind: "all" }, projects: null },
		target: scope,
		input: { jobId },
	});
}

test("agent purge handles wide attribute fanout without abandoning its memory page", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now);
		db.prepare(
			"INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES ('memory',?,'evidence',?,?)",
		).run(scope.agentId, now, now);
		db.prepare(
			"INSERT INTO entities(id,agent_id,name,canonical_name,entity_type,created_at,updated_at) VALUES ('entity',?,'entity','entity','concept',?,?)",
		).run(scope.agentId, now, now);
		db.prepare(
			"INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name,created_at,updated_at) VALUES ('aspect','entity',?,'aspect','aspect',?,?)",
		).run(scope.agentId, now, now);
		db.prepare(`WITH RECURSIVE attribute(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM attribute WHERE n<257)
			INSERT INTO entity_attributes(id,aspect_id,agent_id,kind,content,normalized_content,status,memory_id,created_at,updated_at)
			SELECT 'attribute-'||n,'aspect',?1,'attribute','sample-'||n,'sample-'||n,'active','memory',?2,?2 FROM attribute`).run(
			scope.agentId,
			now,
		);
		expect(purgeToCompletion(core)?.rows).toMatchObject({ memories: 1, entity_attributes: 257 });
		expect(db.prepare("SELECT 1 FROM entity_attributes WHERE agent_id=?").get(scope.agentId)).toBeNull();
	} finally {
		core.close();
	}
});
