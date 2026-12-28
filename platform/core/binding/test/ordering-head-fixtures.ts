import assert from "node:assert/strict";
import { domainCall } from "@signet/core-binding";
import { type Context, type Fixtures, local, payload, target } from "./ordering-domain-fixtures";

export function headFixtures({ handle, now }: Context): Fixtures {
	const db = handle.connection();
	const text = "Exact durable head replay evidence.";
	function seed(agentId: string) {
		const passId = `${agentId}-pass`;
		const memory = `${agentId}-memory`;
		db.prepare(
			"INSERT INTO memories(id,agent_id,memory_kind,type,visibility,content,created_at,updated_at) VALUES(?,?,'episodic','fact','private',?,?,?)",
		).run(memory, agentId, text, now, now);
		db.prepare(
			"INSERT INTO dreaming_passes(id,agent_id,scope_key,mode,status,head_base_revision) VALUES(?,?,?,'incremental-content','running',0)",
		).run(passId, agentId, agentId);
		return {
			target: { ...target, scope: { ...target.scope, agentId } },
			input: {
				input: {
					passId,
					entries: [{ entryId: "fixture", text, support: [{ source_ref: `memory:${memory}`, quote: text }] }],
				},
			},
		};
	}
	return {
		"head.commit": () => {
			const fixture = seed("head-commit-fixture");
			return payload({ op: "head.commit", input: fixture.input }, local, fixture.target);
		},
		"head.ackPublication": () => {
			const fixture = seed("head-publication-fixture");
			const committed = domainCall(handle, "head.commit", {
				requestId: "head-publication-seed",
				now,
				deadlineMs: 5000,
				actor: local,
				...fixture,
			});
			assert.equal(committed.code, "COMMITTED");
			const { revision, hash } = committed;
			if (revision === undefined || hash === undefined) throw new Error("Missing publication witness");
			return payload({ op: "head.ackPublication", input: { revision, contentHash: hash } }, local, fixture.target);
		},
	};
}
