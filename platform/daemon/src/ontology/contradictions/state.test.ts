import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { applyFtsOverlapFeedback, decayAspectWeights } from "../proposals/aspect-feedback";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { migrationAt } from "../../../../core/binding/test/migrations/fixture.ts";
const upgradeDreamingPartitions = migrationAt(179);

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { markImportedSourceUnsupported } from "../../sources/lifecycle/imported-lifecycle";
import { propagateMemoryStatus } from "../graph/knowledge-graph";
import { DEFAULT_PIPELINE_V2 } from "../../config/memory-config";
import { dreamingPassPartition, recordContradictionsInTx } from "@signet/core-binding";
import { localAllReadScope } from "@signet/core";
import { getContradiction, listContradictions } from "../../../test-support/assertion-fixture";
import { applyOntologyOperation } from "../proposals/proposals";
import { createDreamingCapabilities } from "../../dreaming/operations/capabilities";
import { uninstallSkillNode } from "../../workers/skills/graph";
import { createRateLimiter, pruneGenericEntities } from "../../db/maintenance/repair-actions";
import { registerOntologyRoutes } from "../../http/routes/ontology-routes";
import { purgeSourceOwnedRows } from "../../sources/lifecycle/purge";

const own = (agentId: string) => localAllReadScope({ kind: "own", agentId });

describe("persisted ontology contradictions", () => {
	let dir = "";
	let previousSignetPath: string | undefined;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-ontology-contradictions-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(join(dir, "agent.yaml"), "name: OntologyContradictionTest\n");
		previousSignetPath = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = dir;
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
		getDbAccessor().withWriteTx((db) => upgradeDreamingPartitions(db));
	});

	afterEach(async () => {
		await closeDbAccessor();
		if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = previousSignetPath;
		rmSync(dir, { recursive: true, force: true });
	});

	async function addClaim(agentId: string, value: string, sourceId: string, sourceKind = "fixture") {
		return applyOntologyOperation(getDbAccessor(), {
			author: { userId: null, credential: "system" },
			agentId,
			actor: "contradiction-test",
			operation: "add_claim_value",
			payload: {
				entity: "Runtime",
				entity_type: "system",
				aspect: "configuration",
				group_key: "runtime",
				claim_key: "default_mode",
				value,
			},
			evidence: [{ quote: value, source_id: sourceId }],
			sourceKind,
			sourceId,
			sourcePath: `fixtures/${sourceId}.json`,
		});
	}

	async function setClaim(agentId: string, value: string, sourceId: string) {
		return applyOntologyOperation(getDbAccessor(), {
			author: { userId: null, credential: "system" },
			agentId,
			actor: "contradiction-test",
			operation: "set_claim_value",
			payload: {
				entity: "Runtime",
				entity_type: "system",
				aspect: "configuration",
				group_key: "runtime",
				claim_key: "default_mode",
				value,
			},
			evidence: [{ quote: value, source_id: sourceId }],
			sourceKind: "fixture",
			sourceId,
			sourcePath: `fixtures/${sourceId}.json`,
		});
	}

	async function supersedeClaim(agentId: string, oldValue: string, newValue: string, sourceId: string) {
		return applyOntologyOperation(getDbAccessor(), {
			author: { userId: null, credential: "system" },
			agentId,
			actor: "contradiction-test",
			operation: "supersede_claim_value",
			payload: {
				entity: "Runtime",
				entity_type: "system",
				aspect: "configuration",
				group_key: "runtime",
				claim_key: "default_mode",
				old_value: oldValue,
				new_value: newValue,
			},
			evidence: [{ quote: newValue, source_id: sourceId }],
			sourceKind: "fixture",
			sourceId,
			sourcePath: `fixtures/${sourceId}.json`,
		});
	}

	function storedStatuses(agentId: string): Array<{ status: string; updated_at: string }> {
		return getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT status, updated_at FROM ontology_contradictions WHERE agent_id = ? ORDER BY id")
					.all(agentId) as Array<{ status: string; updated_at: string }>,
		);
	}

	async function seedContradiction(): Promise<string> {
		await addClaim("owner", "Runtime mode is enabled by default.", "source-enabled");
		await addClaim("owner", "Runtime mode is disabled by default.", "source-disabled");
		expect(storedStatuses("owner").map((row) => row.status)).toEqual(["active"]);
		const attributeId = getDbAccessor().withReadDb(
			(db) =>
				(
					db
						.prepare("SELECT id FROM entity_attributes WHERE agent_id = ? AND source_id = ?")
						.get("owner", "source-enabled") as { id: string } | null
				)?.id,
		);
		if (attributeId === undefined) throw new Error("expected enabled claim fixture");
		return attributeId;
	}

	it("labels contradiction snapshots and preserves both attribute copy edges in the pass transaction", async () => {
		const left = await addClaim("owner", "Runtime mode is enabled by default.", "source-enabled");
		const right = await addClaim("owner", "Runtime mode is disabled by default.", "source-disabled");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("DELETE FROM evidence_citations WHERE derived_kind = 'contradiction'").run();
			db.prepare("DELETE FROM ontology_contradictions").run();
			db.prepare("INSERT INTO compartments (id, key, created_at) VALUES (91, 'alpha', datetime('now'))").run();
			db.prepare("INSERT INTO compartment_members (compartment_id, classification_id) VALUES (91, 'alpha')").run();
			db.prepare("UPDATE entities SET compartment_id = 91").run();
			db.prepare("UPDATE entity_aspects SET compartment_id = 91").run();
			db.prepare("UPDATE entity_attributes SET compartment_id = 91 WHERE id = ?").run(right.result?.attributeId);
			db.prepare(
				"INSERT INTO dreaming_passes (id, agent_id, scope_key, compartment_id) VALUES ('pass-copy', 'owner', 'owner', 91)",
			).run();
			if (typeof right.result?.attributeId !== "string") throw new Error("Missing candidate attribute");
			recordContradictionsInTx(db, {
				agentId: "owner",
				attributeId: right.result.attributeId,
				partition: dreamingPassPartition(db, "pass-copy", "owner"),
			});
		});
		expect(
			getDbAccessor().withReadDb((db) =>
				db.prepare("SELECT compartment_id, status FROM ontology_contradictions").all(),
			),
		).toEqual([{ compartment_id: 91, status: "active" }]);
		expect(
			getDbAccessor().withReadDb((db) =>
				db
					.prepare(
						"SELECT evidence_kind, evidence_id FROM evidence_citations WHERE derived_kind = 'contradiction' ORDER BY evidence_id",
					)
					.all(),
			),
		).toEqual(
			[left.result?.attributeId, right.result?.attributeId]
				.sort()
				.map((id) => ({ evidence_kind: "attribute", evidence_id: id })),
		);
	});

	it("reads contradictions without reconciling them", async () => {
		const attributeId = await seedContradiction();
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE entity_attributes SET status = 'archived' WHERE id = ?").run(attributeId);
		});
		const before = storedStatuses("owner");

		const listed = await listContradictions({ agentId: "owner" }, own("owner"));
		const contradiction = listed.items[0];
		if (!contradiction) throw new Error("expected contradiction fixture");
		expect((await getContradiction({ agentId: "owner", id: contradiction.id }, own("owner")))?.status).toBe("active");
		expect(storedStatuses("owner")).toEqual(before);
	});

	it("reconciles when imported-source lifecycle archives a competing claim", async () => {
		await seedContradiction();
		await markImportedSourceUnsupported({ agentId: "owner", sourceId: "source-enabled", principal: { kind: "local" } });
		expect(storedStatuses("owner").map((row) => row.status)).toEqual(["resolved"]);
	});

	it("background memory status propagation skips a fenced agent without writing attributes or contradictions", async () => {
		const attributeId = await seedContradiction();
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memories SET is_deleted=1 WHERE id=(SELECT memory_id FROM entity_attributes WHERE id=?)").run(
				attributeId,
			);
			db.prepare("DELETE FROM ontology_contradictions WHERE agent_id='owner'").run();
			db.prepare(
				"INSERT INTO agents(id,name,created_at,updated_at,archived_at) VALUES ('owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
			).run();
		});
		const snapshot = () =>
			getSyncDbAccessor().withReadDb((db) => ({
				attributes: db.prepare("SELECT * FROM entity_attributes WHERE agent_id='owner' ORDER BY id").all(),
				contradictions: db.prepare("SELECT * FROM ontology_contradictions WHERE agent_id='owner' ORDER BY id").all(),
			}));
		const before = snapshot();
		expect(await propagateMemoryStatus(getDbAccessor(), "owner")).toBe(0);
		expect(snapshot()).toEqual(before);
	});

	it("fenced ontology weights do not decay or advance with FTS feedback", async () => {
		const attributeId = await seedContradiction();
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE entity_aspects SET weight=0.8,updated_at='2020-01-01' WHERE agent_id='owner'").run();
			db.prepare(`INSERT INTO session_memories(id,session_key,agent_id,memory_id,source,final_score,rank,was_injected,fts_hit_count,created_at)
				SELECT 'fence-feedback','session','owner',memory_id,'fts_only',0,0,0,1,'2020-01-01' FROM entity_attributes WHERE id=?`).run(
				attributeId,
			);
			db.prepare("DELETE FROM ontology_contradictions WHERE agent_id='owner'").run();
			db.prepare(
				"INSERT INTO agents(id,name,created_at,updated_at,archived_at) VALUES ('owner','owner',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
			).run();
		});
		const snapshot = () =>
			getSyncDbAccessor().withReadDb((db) =>
				db.prepare("SELECT * FROM entity_aspects WHERE agent_id='owner' ORDER BY id").all(),
			);
		const before = snapshot();
		expect(decayAspectWeights(getDbAccessor(), "owner", { decayRate: 0.1, minWeight: 0.1, staleDays: 30 })).toBe(0);
		expect(snapshot()).toEqual(before);
		expect(
			applyFtsOverlapFeedback(getDbAccessor(), "session", "owner", { delta: 0.1, minWeight: 0.1, maxWeight: 1 }),
		).toEqual({
			aspectsUpdated: 0,
			totalFtsConfirmations: 0,
		});
		expect(snapshot()).toEqual(before);
		getSyncDbAccessor().withWriteTx((db) => db.prepare("UPDATE agents SET archived_at=NULL WHERE id='owner'").run());
		expect(
			decayAspectWeights(getDbAccessor(), "owner", { decayRate: 0.1, minWeight: 0.1, staleDays: 30 }),
		).toBeGreaterThan(0);
		expect(
			applyFtsOverlapFeedback(getDbAccessor(), "session", "owner", { delta: 0.1, minWeight: 0.1, maxWeight: 1 }),
		).toEqual({
			aspectsUpdated: 1,
			totalFtsConfirmations: 1,
		});
	});

	it("reconciles when memory status propagation supersedes a competing claim", async () => {
		const attributeId = await seedContradiction();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"UPDATE memories SET is_deleted = 1 WHERE id = (SELECT memory_id FROM entity_attributes WHERE id = ?)",
			).run(attributeId);
		});
		expect(await propagateMemoryStatus(getDbAccessor(), "owner")).toBeGreaterThan(0);
		expect(storedStatuses("owner").map((row) => row.status)).toEqual(["resolved"]);
	});

	it("purges contradiction snapshots when generic repair removes their claim evidence", async () => {
		await seedContradiction();
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE entities SET name = 'Sender', canonical_name = 'sender' WHERE agent_id = ? AND name = ?").run(
				"owner",
				"Runtime",
			);
		});
		const result = await pruneGenericEntities(
			getDbAccessor(),
			{ ...DEFAULT_PIPELINE_V2, shadowMode: false, mutationsFrozen: false },
			{ reason: "test run", actor: "test-operator", actorType: "operator" },
			createRateLimiter(),
			{ agentId: "owner", dryRun: false },
		);
		expect(result.outcome.status).toBe("completed");
		expect(result.affected).toBe(1);
		expect(storedStatuses("owner")).toEqual([]);
	});

	it("reconciles when skill uninstall deletes the contested entity", async () => {
		await seedContradiction();
		const entityId = getDbAccessor().withReadDb(
			(db) =>
				(
					db.prepare("SELECT id FROM entities WHERE agent_id = ? AND name = ?").get("owner", "Runtime") as {
						id: string;
					} | null
				)?.id,
		);
		if (entityId === undefined) throw new Error("expected contested entity fixture");
		const result = await uninstallSkillNode({ skillName: "runtime", agentId: "owner", entityId }, getDbAccessor());
		expect(result.removed).toBe(true);
		expect(storedStatuses("owner").map((row) => row.status)).toEqual(["resolved"]);
	});

	it("records set-claim contradiction evidence before governance supersedes the prior value", async () => {
		await setClaim("owner", "Runtime mode is enabled by default.", "source-enabled");
		const result = await setClaim("owner", "Runtime mode is disabled by default.", "source-disabled");

		expect(result.result?.contradictionIds).toEqual([expect.any(String)]);
		const all = await listContradictions({ agentId: "owner", status: "all" }, own("owner"));
		expect(all.items).toHaveLength(1);
		expect(all.items[0]?.status).toBe("resolved");
		expect([all.items[0]?.leftSourceId, all.items[0]?.rightSourceId]).toEqual(
			expect.arrayContaining(["source-enabled", "source-disabled"]),
		);
		expect([...(all.items[0]?.leftEvidence ?? []), ...(all.items[0]?.rightEvidence ?? [])]).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ source_id: "source-enabled" }),
				expect.objectContaining({ source_id: "source-disabled" }),
			]),
		);
		expect((await listContradictions({ agentId: "owner" }, own("owner"))).items).toHaveLength(0);
	});

	it("records supersede-claim contradiction evidence atomically with replacement", async () => {
		await addClaim("owner", "Runtime mode is enabled by default.", "source-enabled");
		const result = await supersedeClaim(
			"owner",
			"Runtime mode is enabled by default.",
			"Runtime mode is disabled by default.",
			"source-disabled",
		);

		expect(result.result?.replacementCreated).toBe(true);
		const all = await listContradictions({ agentId: "owner", status: "all" }, own("owner"));
		expect(all.items).toHaveLength(1);
		expect(all.items[0]?.status).toBe("resolved");
		expect([all.items[0]?.leftSourceId, all.items[0]?.rightSourceId]).toEqual(
			expect.arrayContaining(["source-enabled", "source-disabled"]),
		);
		expect((await listContradictions({ agentId: "owner" }, own("owner"))).items).toHaveLength(0);
	});

	it("keeps idempotent and non-contradictory set writes out of the ledger", async () => {
		const first = await setClaim("owner", "Runtime mode is enabled by default.", "source-enabled");
		const duplicate = await setClaim("owner", "Runtime mode is enabled by default.", "source-enabled");

		expect(first.result?.contradictionIds).toEqual([]);
		expect(duplicate.result?.deduped).toBe(true);
		expect(duplicate.result?.contradictionIds).toEqual([]);
		expect((await listContradictions({ agentId: "owner", status: "all" }, own("owner"))).items).toHaveLength(0);
	});

	it("rolls back set-claim mutation when contradiction ledger insertion fails", async () => {
		await addClaim("owner", "Runtime mode is enabled by default.", "source-enabled");
		getDbAccessor().withWriteTx((db) => {
			db.exec(`
				CREATE TRIGGER fail_ontology_contradiction_insert
				BEFORE INSERT ON ontology_contradictions
				BEGIN
					SELECT RAISE(ABORT, 'ledger write failed');
				END;
			`);
		});

		await expect(setClaim("owner", "Runtime mode is disabled by default.", "source-disabled")).rejects.toThrow(
			"ledger write failed",
		);
		const active = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						`SELECT content FROM entity_attributes
						 WHERE agent_id = ? AND status = 'active' AND claim_key = ?`,
					)
					.all("owner", "default_mode") as Array<{ content: string }>,
		);
		expect(active).toEqual([{ content: "Runtime mode is enabled by default." }]);
		expect((await listContradictions({ agentId: "owner", status: "all" }, own("owner"))).items).toHaveLength(0);
	});

	it("persists one evidence-linked observation for competing active claims", async () => {
		const left = await addClaim("owner", "Runtime mode is enabled by default.", "source-enabled", "authoritative");
		const leftAttributeId = left.result?.attributeId;
		if (typeof leftAttributeId !== "string") throw new Error("expected left claim fixture");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memories SET scope = ?, visibility = ? WHERE id = ? AND agent_id = ?").run(
				"project:runtime",
				"private",
				leftAttributeId,
				"owner",
			);
		});
		const right = await addClaim("owner", "Runtime mode is disabled by default.", "source-disabled", "unverified");
		await addClaim("other", "Runtime mode is enabled by default.", "other-enabled");

		const active = await listContradictions({ agentId: "owner" }, own("owner"));
		expect(active.count).toBe(1);
		expect(active.items).toHaveLength(1);
		const contradiction = active.items[0];
		if (!contradiction) throw new Error("expected contradiction fixture");
		expect(contradiction).toMatchObject({
			agentId: "owner",
			entityName: "Runtime",
			aspectName: "configuration",
			groupKey: "runtime",
			claimKey: "default_mode",
			detector: "lexical",
			status: "active",
		});
		expect([contradiction.leftSourceKind, contradiction.rightSourceKind]).toEqual(
			expect.arrayContaining(["authoritative", "unverified"]),
		);
		expect([contradiction.leftScope, contradiction.rightScope]).toEqual(
			expect.arrayContaining(["project:runtime", null]),
		);
		expect([contradiction.leftVisibility, contradiction.rightVisibility]).toEqual(
			expect.arrayContaining(["private", "global"]),
		);
		expect([contradiction.leftContent, contradiction.rightContent]).toEqual(
			expect.arrayContaining(["Runtime mode is enabled by default.", "Runtime mode is disabled by default."]),
		);
		expect([contradiction.leftSourceId, contradiction.rightSourceId]).toEqual(
			expect.arrayContaining(["source-enabled", "source-disabled"]),
		);
		expect(contradiction.leftEvidence).toEqual(
			expect.arrayContaining([expect.objectContaining({ quote: expect.any(String) })]),
		);
		expect(contradiction.rightEvidence).toEqual(
			expect.arrayContaining([expect.objectContaining({ quote: expect.any(String) })]),
		);
		expect([left.result?.attributeId, right.result?.attributeId]).toEqual(
			expect.arrayContaining([contradiction.leftAttributeId, contradiction.rightAttributeId]),
		);

		const other = await listContradictions({ agentId: "other" }, own("other"));
		expect(other.items).toHaveLength(0);
		const duplicate = await addClaim("owner", "Runtime mode is disabled by default.", "source-disabled");
		expect(duplicate.result?.deduped).toBe(true);
		expect((await listContradictions({ agentId: "owner" }, own("owner"))).count).toBe(1);
	});

	it("resolves source removal while retaining snapshots and provenance", async () => {
		await addClaim("owner", "Runtime mode is enabled by default.", "source-enabled");
		await addClaim("owner", "Runtime mode is disabled by default.", "source-disabled");

		await purgeSourceOwnedRows({ agentId: "owner", sourceId: "source-enabled" });

		const stored = getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT * FROM ontology_contradictions WHERE agent_id = 'owner'").all(),
		);
		expect(stored).toEqual([
			expect.objectContaining({
				status: "resolved",
				resolution_reason: "one competing claim is no longer active",
				left_content: expect.any(String),
				right_content: expect.any(String),
			}),
		]);
		expect(stored.flatMap((row) => [row.left_source_id, row.right_source_id])).toEqual(
			expect.arrayContaining(["source-enabled", "source-disabled"]),
		);
		expect((await listContradictions({ agentId: "owner" }, own("owner"))).items).toHaveLength(0);
	});

	it("keeps current-claim governance separate from contradiction state", async () => {
		await applyOntologyOperation(getDbAccessor(), {
			author: { userId: null, credential: "system" },
			agentId: "owner",
			actor: "contradiction-test",
			operation: "set_claim_value",
			payload: {
				entity: "Runtime",
				entity_type: "system",
				aspect: "configuration",
				group_key: "runtime",
				claim_key: "default_mode",
				value: "Runtime mode is enabled by default.",
			},
			sourceKind: "fixture",
			sourceId: "source-enabled",
		});
		await addClaim("owner", "Runtime mode is disabled by default.", "source-disabled");

		const activeBeforeSet = await listContradictions({ agentId: "owner" }, own("owner"));
		expect(activeBeforeSet.items).toHaveLength(1);
		await applyOntologyOperation(getDbAccessor(), {
			author: { userId: null, credential: "system" },
			agentId: "owner",
			actor: "contradiction-test",
			operation: "set_claim_value",
			payload: {
				entity: "Runtime",
				entity_type: "system",
				aspect: "configuration",
				group_key: "runtime",
				claim_key: "default_mode",
				value: "Runtime mode is automatic by default.",
			},
			sourceKind: "fixture",
			sourceId: "source-automatic",
		});

		const all = await listContradictions({ agentId: "owner", status: "all" }, own("owner"));
		expect(all.items).toHaveLength(1);
		expect(all.items[0]?.status).toBe("resolved");
		const activeClaims = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						`SELECT content FROM entity_attributes
						 WHERE agent_id = ? AND status = 'active' AND claim_key = ?
						 ORDER BY content`,
					)
					.all("owner", "default_mode") as Array<{ content: string }>,
		);
		expect(activeClaims).toEqual([{ content: "Runtime mode is automatic by default." }]);
	});

	it("exposes scoped contradiction reads through the recall-authorized route", async () => {
		await addClaim("owner", "Runtime mode is enabled by default.", "source-enabled");
		await addClaim("owner", "Runtime mode is disabled by default.", "source-disabled");
		const contradiction = (await listContradictions({ agentId: "owner" }, own("owner"))).items[0];
		if (!contradiction) throw new Error("expected contradiction fixture");

		const app = new Hono();
		registerOntologyRoutes(app);
		const listResponse = await app.request("/api/ontology/contradictions?agent_id=owner");
		expect(listResponse.status).toBe(200);
		expect((await listResponse.json()) as { readonly count?: number }).toMatchObject({ count: 1 });

		const crossAgentResponse = await app.request(`/api/ontology/contradictions/${contradiction.id}?agent_id=other`);
		expect(crossAgentResponse.status).toBe(404);
	});

	it("makes persisted observations available to the scoped Dreaming reader", async () => {
		const first = await addClaim("owner", "Runtime mode is enabled by default.", "source-enabled");
		await addClaim("owner", "Runtime mode is disabled by default.", "source-disabled");
		const capability = createDreamingCapabilities({
			accessor: getDbAccessor(),
			agentId: "owner",
			actor: "dreaming-test",
		}).find((item) => item.id === "list_aspect_claims");
		if (!capability) throw new Error("list_aspect_claims capability was not registered");

		const result = await capability.invoke({
			agentId: "owner",
			entityId: first.result?.entityId,
			aspectId: first.result?.aspectId,
			include: ["contradictions"],
		});
		expect(result).toMatchObject({ ok: true, contradictions: { count: 1 } });
	});
});
