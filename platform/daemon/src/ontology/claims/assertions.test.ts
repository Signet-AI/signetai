import { localAllReadScope } from "@signet/core";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import {
	archiveEpistemicAssertion,
	createEpistemicAssertion,
	getEpistemicAssertion,
	linkEpistemicAssertionClaim,
	listEpistemicAssertions,
	OntologyAssertionError,
	supersedeEpistemicAssertion,
} from "./assertions";
import { extractOntologyProposals } from "../extraction/source-extraction";
import { registerOntologyRoutes } from "../../http/routes/ontology-routes";

const own = (agentId: string) => localAllReadScope({ kind: "own", agentId });

describe("epistemic assertions", () => {
	let dir = "";

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-ontology-assertions-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('entity-signet', 'Signet', 'signet', 'project', 'ant', 1, ?, ?)`,
			).run("2026-05-16T00:00:00.000Z", "2026-05-16T00:00:00.000Z");
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('entity-other', 'Other', 'other', 'project', 'dot', 1, ?, ?)`,
			).run("2026-05-16T00:00:00.000Z", "2026-05-16T00:00:00.000Z");
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('entity-rival', 'Rival', 'rival', 'project', 'ant', 1, ?, ?)`,
			).run("2026-05-16T00:00:00.000Z", "2026-05-16T00:00:00.000Z");
			db.prepare(
				`INSERT INTO entity_aspects
				 (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('aspect-signet', 'entity-signet', 'ant', 'architecture', 'architecture', 0.7, ?, ?)`,
			).run("2026-05-16T00:00:00.000Z", "2026-05-16T00:00:00.000Z");
			db.prepare(
				`INSERT INTO entity_attributes
				 (id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance,
				  status, group_key, claim_key, created_at, updated_at)
				 VALUES ('attr-signet', 'aspect-signet', 'ant', 'attribute', 'Signet has epistemic assertions.',
				  'signet has epistemic assertions.', 0.9, 0.8, 'active', 'ontology', 'epistemic_assertions', ?, ?)`,
			).run("2026-05-16T00:00:00.000Z", "2026-05-16T00:00:00.000Z");
			db.prepare(
				`INSERT INTO entity_aspects
				 (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('aspect-other', 'entity-other', 'dot', 'architecture', 'architecture', 0.7, ?, ?)`,
			).run("2026-05-16T00:00:00.000Z", "2026-05-16T00:00:00.000Z");
			db.prepare(
				`INSERT INTO entity_attributes
				 (id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance,
				  status, group_key, claim_key, created_at, updated_at)
				 VALUES ('attr-other', 'aspect-other', 'dot', 'attribute', 'Other has a different belief.',
				  'other has a different belief.', 0.9, 0.8, 'active', 'ontology', 'epistemic_assertions', ?, ?)`,
			).run("2026-05-16T00:00:00.000Z", "2026-05-16T00:00:00.000Z");
			db.prepare(
				`INSERT INTO entity_attributes
				 (id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance,
				  status, group_key, claim_key, created_at, updated_at)
				 VALUES ('attr-superseded', 'aspect-signet', 'ant', 'attribute', 'Old assertion claim.',
				  'old assertion claim.', 0.5, 0.4, 'superseded', 'ontology', 'epistemic_assertions', ?, ?),
				 ('attr-deleted', 'aspect-signet', 'ant', 'attribute', 'Deleted assertion claim.',
				  'deleted assertion claim.', 0.5, 0.4, 'deleted', 'ontology', 'epistemic_assertions', ?, ?)`,
			).run(
				"2026-05-16T00:00:00.000Z",
				"2026-05-16T00:00:00.000Z",
				"2026-05-16T00:00:00.000Z",
				"2026-05-16T00:00:00.000Z",
			);
		});
	});

	afterEach(async () => {
		await closeDbAccessor();
		rmSync(dir, { recursive: true, force: true });
	});

	it("rejects mutations of an existing assertion after its agent is archived", () => {
		const accessor = getDbAccessor();
		const input = {
			agentId: "ant",
			entityId: "entity-signet",
			predicate: "claims",
			content: "Preserve existing evidence",
			createdBy: "test",
			evidence: [{ source_kind: "test", quote: "assertion" }],
		};
		const assertion = createEpistemicAssertion(accessor, input);
		const read = () =>
			getSyncDbAccessor().withReadDb((db) => ({
				assertions: db.prepare("SELECT * FROM epistemic_assertions ORDER BY id").all(),
				citations: db.prepare("SELECT * FROM evidence_citations ORDER BY rowid").all(),
			}));
		const before = read();
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at,archived_at) VALUES ('ant','ant',?,?,?)").run(
				"2026-05-16T00:00:00.000Z",
				"2026-05-16T00:00:00.000Z",
				"2026-05-16T00:00:00.000Z",
			);
		});
		const writes = [
			() => archiveEpistemicAssertion(accessor, { id: assertion.id, agentId: "ant", actor: "test" }),
			() => linkEpistemicAssertionClaim(accessor, { id: assertion.id, agentId: "ant", attributeId: "attr-signet" }),
			() =>
				supersedeEpistemicAssertion(accessor, { ...input, oldAssertionId: assertion.id, content: "Do not write this" }),
		];
		for (const write of writes) {
			expect(write).toThrow("agent_write_fenced");
			expect(read()).toEqual(before);
		}
	});

	it("creates, lists, and reads a source-attributed assertion", async () => {
		getDbAccessor().withWriteTx((db) =>
			db
				.prepare(
					"INSERT INTO session_transcripts(session_key,content,agent_id,created_at) VALUES('session-1','who believes what','ant',datetime('now'))",
				)
				.run(),
		);
		const assertion = createEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			entity: "Signet",
			predicate: "believes",
			content: "Signet should model who believes what over time.",
			speaker: "Nicholai",
			assertedAt: "2026-05-16T19:36:00.000Z",
			confidence: 0.91,
			evidence: [{ quote: "who believes what" }],
			sourceKind: "transcript",
			sourceId: "session-1",
			createdBy: "test",
		});

		expect(assertion.subjectEntityName).toBe("Signet");
		expect(assertion.predicate).toBe("believes");
		expect(assertion.confidence).toBeCloseTo(0.91);
		expect(assertion.evidence).toEqual([{ quote: "who believes what" }]);

		const list = await listEpistemicAssertions({ agentId: "ant", speaker: "Nicholai" }, own("ant"));
		expect(list.items).toHaveLength(1);
		expect(list.items[0]?.id).toBe(assertion.id);
		expect((await getEpistemicAssertion(getDbAccessor(), { agentId: "ant", id: assertion.id }))?.content).toContain(
			"believes what",
		);
		expect((await listEpistemicAssertions({ agentId: "dot", status: "all" }, own("dot"))).items).toHaveLength(0);
	});

	it("keeps directional beliefs separate by the agent-scoped observer", async () => {
		const ant = createEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			observerId: "ant",
			entity: "Signet",
			predicate: "believes",
			content: "Signet is reliable for local-first memory.",
			speaker: "Alice",
			evidence: [{ quote: "Alice believes local-first" }],
		});
		const dot = createEpistemicAssertion(getDbAccessor(), {
			agentId: "dot",
			observerId: "dot",
			entity: "Other",
			predicate: "believes",
			content: "Signet needs stronger multi-agent projections.",
			speaker: "Bob",
			evidence: [{ quote: "Bob believes projections" }],
		});

		expect(ant.observerId).toBe("ant");
		expect(dot.observerId).toBe("dot");
		expect((await listEpistemicAssertions({ agentId: "ant", observerId: "ant" }, own("ant"))).items).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: ant.id, content: ant.content })]),
		);
		expect((await listEpistemicAssertions({ agentId: "dot", observerId: "dot" }, own("dot"))).items).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: dot.id, content: dot.content })]),
		);
		expect((await listEpistemicAssertions({ agentId: "ant" }, own("ant"))).items).toHaveLength(1);
	});

	it("exposes observer-scoped assertion queries through the API", async () => {
		const assertion = createEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			entity: "Signet",
			predicate: "believes",
			content: "The API preserves directional belief reads.",
			evidence: [{ quote: "directional API" }],
		});
		const app = new Hono();
		registerOntologyRoutes(app);

		const allowed = await app.request("/api/ontology/assertions?agent_id=ant&observer_id=ant");
		expect(allowed.status).toBe(200);
		const payload = (await allowed.json()) as { readonly items: readonly { readonly id: string }[] };
		expect(payload.items.some((item) => item.id === assertion.id)).toBe(true);

		const denied = await app.request("/api/ontology/assertions?agent_id=ant&observer_id=dot");
		expect(denied.status).toBe(403);
	});

	it("previews interleaved assertions before explicit observer-scoped writes", async () => {
		const now = "2026-08-14T00:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('shared-ant', 'Shared Person', 'shared person', 'person', 'ant', 1, ?, ?),
				        ('shared-dot', 'Shared Person', 'shared person', 'person', 'dot', 1, ?, ?)`,
			).run(now, now, now, now);
			const insertTranscript = db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at, completed_at)
				 VALUES (?, ?, 'eval', '/observer-test', ?, ?, ?, ?)`,
			);
			insertTranscript.run(
				"shared-conversation-ant",
				JSON.stringify({
					messages: [
						{ speaker: "Alice", text: "Shared Person prefers local-first memory." },
						{ speaker: "Bob", text: "Shared Person prefers hosted memory." },
					],
					assertions: [
						{
							entity: "Shared Person",
							predicate: "believes",
							content: "Shared Person prefers local-first memory.",
							speaker: "Alice",
							evidence: [{ quote: "Alice: local-first" }],
						},
					],
				}),
				"ant",
				now,
				now,
				now,
			);
			insertTranscript.run(
				"shared-conversation-dot",
				JSON.stringify({
					messages: [
						{ speaker: "Alice", text: "Shared Person prefers local-first memory." },
						{ speaker: "Bob", text: "Shared Person prefers hosted memory." },
					],
					assertions: [
						{
							entity: "Shared Person",
							predicate: "believes",
							content: "Shared Person prefers hosted memory.",
							speaker: "Bob",
							evidence: [{ quote: "Bob: hosted" }],
						},
					],
				}),
				"dot",
				now,
				now,
				now,
			);
		});

		const extractedAnt = await extractOntologyProposals(getDbAccessor(), {
			author: { userId: null, credential: "system" },
			agentId: "ant",
			from: "shared-conversation-ant",
		});
		const extractedDot = await extractOntologyProposals(getDbAccessor(), {
			author: { userId: null, credential: "system" },
			agentId: "dot",
			from: "shared-conversation-dot",
		});
		expect(extractedAnt.writtenAssertionCount).toBe(0);
		expect(extractedDot.writtenAssertionCount).toBe(0);
		for (const [agentId, result] of [
			["ant", extractedAnt],
			["dot", extractedDot],
		] as const)
			for (const assertion of result.assertions)
				createEpistemicAssertion(getDbAccessor(), {
					agentId,
					...assertion,
					entityId: assertion.entity_id,
					sourceKind: "transcript",
					sourceId: `shared-conversation-${agentId}`,
				});

		const app = new Hono();
		registerOntologyRoutes(app);
		const antResponse = await app.request(
			"/api/ontology/assertions?agent_id=ant&observer_id=ant&entity=Shared%20Person",
		);
		const dotResponse = await app.request(
			"/api/ontology/assertions?agent_id=dot&observer_id=dot&entity=Shared%20Person",
		);
		expect(antResponse.status).toBe(200);
		expect(dotResponse.status).toBe(200);
		const antPayload = (await antResponse.json()) as {
			readonly items: readonly { readonly observerId: string; readonly content: string }[];
		};
		const dotPayload = (await dotResponse.json()) as {
			readonly items: readonly { readonly observerId: string; readonly content: string }[];
		};
		expect(antPayload.items).toHaveLength(1);
		expect(dotPayload.items).toHaveLength(1);
		expect(antPayload.items[0]?.observerId).toBe("ant");
		expect(dotPayload.items[0]?.observerId).toBe("dot");
		expect(antPayload.items[0]?.content).not.toBe(dotPayload.items[0]?.content);
	});

	it("rejects a peer observer and cross-scope semantic premise", async () => {
		expect(() =>
			createEpistemicAssertion(getDbAccessor(), {
				agentId: "ant",
				observerId: "dot",
				entity: "Signet",
				predicate: "claims",
				content: "A peer observer must not be fabricated.",
				evidence: [{ quote: "fabricated observer" }],
			}),
		).toThrow(OntologyAssertionError);

		expect(() =>
			createEpistemicAssertion(getDbAccessor(), {
				agentId: "ant",
				observerId: "ant",
				entity: "Signet",
				predicate: "claims",
				content: "Cross-scope premise must not be accepted.",
				evidence: [{ quote: "cross-scope premise" }],
				sourceKind: "ontology_claim",
				sourceId: "attr-other",
			}),
		).toThrow(OntologyAssertionError);

		await expect(listEpistemicAssertions({ agentId: "ant", observerId: "dot" }, own("ant"))).rejects.toThrow(
			OntologyAssertionError,
		);

		expect(() =>
			createEpistemicAssertion(getDbAccessor(), {
				agentId: "ant",
				entity: "Signet",
				predicate: "claims",
				content: "A semantic premise must identify its source row.",
				evidence: [{ quote: "missing source" }],
				sourceKind: "ontology_claim",
			}),
		).toThrow(OntologyAssertionError);
	});

	it("links assertions to same-agent claim attributes and rejects cross-entity links", () => {
		const assertion = createEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			entityId: "entity-signet",
			predicate: "claims",
			content: "Signet has epistemic assertions.",
			evidence: [{ source_kind: "test", quote: "assertion" }],
		});

		const linked = linkEpistemicAssertionClaim(getDbAccessor(), {
			agentId: "ant",
			id: assertion.id,
			attributeId: "attr-signet",
		});
		expect(linked.claimAttributeId).toBe("attr-signet");

		expect(() =>
			linkEpistemicAssertionClaim(getDbAccessor(), {
				agentId: "dot",
				id: assertion.id,
				attributeId: "attr-signet",
			}),
		).toThrow(OntologyAssertionError);
	});

	it("rejects links to inactive claim attribute versions", () => {
		const assertion = createEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			entityId: "entity-signet",
			predicate: "claims",
			content: "Signet has active assertion claims.",
			evidence: [{ source_kind: "test", quote: "active claim" }],
		});

		for (const attributeId of ["attr-superseded", "attr-deleted"]) {
			expect(() =>
				linkEpistemicAssertionClaim(getDbAccessor(), {
					agentId: "ant",
					id: assertion.id,
					attributeId,
				}),
			).toThrow(OntologyAssertionError);
		}

		expect(() =>
			createEpistemicAssertion(getDbAccessor(), {
				agentId: "ant",
				entityId: "entity-signet",
				predicate: "claims",
				content: "Signet should not point new assertions at inactive claim rows.",
				evidence: [{ source_kind: "test", quote: "inactive claim" }],
				claimAttributeId: "attr-superseded",
			}),
		).toThrow(OntologyAssertionError);
	});

	it("archives and supersedes assertions without deleting evidence", async () => {
		const first = createEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			entity: "Signet",
			predicate: "claims",
			content: "Signet only needs similar text search.",
			evidence: [{ quote: "similar text" }],
			sourceKind: "transcript",
		});

		const next = supersedeEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			oldAssertionId: first.id,
			entity: "Signet",
			predicate: "claims",
			content: "Signet needs attributed assertions in addition to similarity.",
			evidence: [{ quote: "who believes what" }],
			sourceKind: "transcript",
		});

		expect(next.supersedesAssertionId).toBe(first.id);
		expect((await getEpistemicAssertion(getDbAccessor(), { agentId: "ant", id: first.id }))?.status).toBe("superseded");

		const archived = archiveEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			id: next.id,
			actor: "test",
			reason: "replaced by claim",
		});
		expect(archived.status).toBe("archived");
		expect(archived.evidence).toEqual([{ quote: "who believes what" }]);
	});

	it("rejects supersede requests that change the subject entity", async () => {
		const first = createEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			entity: "Signet",
			predicate: "believes",
			content: "Signet should keep assertion history entity-scoped.",
			evidence: [{ quote: "entity-scoped history" }],
			sourceKind: "transcript",
		});

		expect(() =>
			supersedeEpistemicAssertion(getDbAccessor(), {
				agentId: "ant",
				oldAssertionId: first.id,
				entityId: "entity-rival",
				predicate: "believes",
				content: "Rival should not enter Signet's assertion history.",
				evidence: [{ quote: "different entity" }],
				sourceKind: "transcript",
			}),
		).toThrow(OntologyAssertionError);

		expect((await getEpistemicAssertion(getDbAccessor(), { agentId: "ant", id: first.id }))?.status).toBe("active");
	});

	it("preserves the old predicate when route supersede omits a replacement predicate", async () => {
		const first = createEpistemicAssertion(getDbAccessor(), {
			agentId: "ant",
			entity: "Signet",
			predicate: "believes",
			content: "Signet should preserve epistemic predicates.",
			evidence: [{ quote: "preserve predicates" }],
			sourceKind: "transcript",
		});
		const app = new Hono();
		registerOntologyRoutes(app);

		const res = await app.request(`/api/ontology/assertions/${first.id}/supersede?agent_id=ant`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				content: "Signet still preserves epistemic predicates.",
				evidence: [{ quote: "still preserves" }],
			}),
		});

		expect(res.status).toBe(200);
		const next = (await res.json()) as { readonly predicate?: string; readonly supersedesAssertionId?: string };
		expect(next.predicate).toBe("believes");
		expect(next.supersedesAssertionId).toBe(first.id);
	});

	it("rejects invalid assertions before writing", () => {
		expect(() =>
			createEpistemicAssertion(getDbAccessor(), {
				agentId: "ant",
				entity: "Signet",
				predicate: "maybe",
				content: "Invalid predicate.",
				evidence: [{ quote: "invalid" }],
			}),
		).toThrow(OntologyAssertionError);

		expect(() =>
			createEpistemicAssertion(getDbAccessor(), {
				agentId: "ant",
				entity: "Signet",
				predicate: "claims",
				content: "No provenance.",
			}),
		).toThrow(OntologyAssertionError);
	});
});
