import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor, MAX_READ_CONNECTIONS } from "../../db/owner/accessor";
import { searchEpisodicSources } from "../../dreaming/evidence/episodic-sources";
import { getDbOwner } from "../../db/owner/runtime";
import { localAllReadScope } from "@signet/core";
import { memberPrincipal, readerScope } from "../../../test-support/reader-scope";
import { graphRead } from "./graph-read";
import { getKnowledgeGraphForConstellation } from "./knowledge-graph";
import { applyOntologyOperation } from "../proposals/proposals";
import { getDreamingEpisodicTokenBacklog } from "../../dreaming/passes/dreaming";
import { renderDreamingEvidence } from "../../dreaming/evidence/evidence";
import { countTokens } from "../../recall/text/tokenizer";

const owned = (agentId: string) => localAllReadScope({ kind: "own", agentId });
const scope = owned("default");

function makeDbPath(): string {
	const dir = join(tmpdir(), `signet-kg-list-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	return join(dir, "memories.db");
}

function seedEntity(
	id: string,
	name: string,
	opts: {
		entityType?: string;
		agentId?: string;
		mentions?: number;
		pinned?: boolean;
		pinnedAt?: string | null;
		updatedAt?: string;
	} = {},
): void {
	const agentId = opts.agentId ?? "default";
	const entityType = opts.entityType ?? "concept";
	const mentions = opts.mentions ?? 1;
	const pinned = opts.pinned ? 1 : 0;
	const pinnedAt = opts.pinnedAt ?? null;
	const updatedAt = opts.updatedAt ?? new Date().toISOString();
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO entities
			 (id, name, entity_type, canonical_name, mentions, agent_id, pinned, pinned_at, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(id, name, entityType, name.toLowerCase(), mentions, agentId, pinned, pinnedAt, updatedAt, updatedAt);
	});
}

function seedAspect(id: string, entityId: string, name: string, agentId = "default"): void {
	const now = new Date().toISOString();
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO entity_aspects
			 (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, 0.5, ?, ?)`,
		).run(id, entityId, agentId, name, name.toLowerCase(), now, now);
	});
}

function seedAttribute(
	id: string,
	aspectId: string,
	opts: {
		agentId?: string;
		kind?: "attribute" | "constraint" | "claim";
		status?: "active" | "superseded";
		content?: string;
		memoryId?: string | null;
		sourceId?: string | null;
		sourceKind?: string | null;
		sourcePath?: string | null;
		sourceRoot?: string | null;
	} = {},
): void {
	const agentId = opts.agentId ?? "default";
	const kind = opts.kind ?? "attribute";
	const status = opts.status ?? "active";
	const content = opts.content ?? `content-${id}`;
	const memoryId = opts.memoryId ?? null;
	const sourceId = opts.sourceId ?? null;
	const sourceKind = opts.sourceKind ?? null;
	const sourcePath = opts.sourcePath ?? null;
	const sourceRoot = opts.sourceRoot ?? null;
	const now = new Date().toISOString();
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO entity_attributes
			 (id, aspect_id, agent_id, memory_id, kind, content, normalized_content,
			  confidence, importance, status, created_at, updated_at,
			  source_id, source_kind, source_path, source_root)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 0.8, 0.5, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			id,
			aspectId,
			agentId,
			memoryId,
			kind,
			content,
			content.toLowerCase(),
			status,
			now,
			now,
			sourceId,
			sourceKind,
			sourcePath,
			sourceRoot,
		);
	});
}

function seedDependency(
	id: string,
	sourceId: string,
	targetId: string,
	opts: { agentId?: string; type?: string; strength?: number } = {},
): void {
	const agentId = opts.agentId ?? "default";
	const type = opts.type ?? "depends_on";
	const strength = opts.strength ?? 0.5;
	const now = new Date().toISOString();
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO entity_dependencies
			 (id, source_entity_id, target_entity_id, agent_id, dependency_type, strength, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(id, sourceId, targetId, agentId, type, strength, now, now);
	});
}

function seedMemory(id: string, agentId = "default"): void {
	const now = new Date().toISOString();
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO memories
			 (id, content, type, agent_id, updated_by, created_at, updated_at, is_deleted)
			 VALUES (?, ?, 'fact', ?, 'test', ?, ?, 0)`,
		).run(id, `content-${id}`, agentId, now, now);
	});
}

function seedAgent(id: string, readPolicy: "isolated" | "shared"): void {
	const now = new Date().toISOString();
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO agents (id, name, read_policy, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET read_policy = excluded.read_policy, updated_at = excluded.updated_at`,
		).run(id, id, readPolicy, now, now);
	});
}

function seedMention(memoryId: string, entityId: string): void {
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO memory_entity_mentions
			 (memory_id, entity_id, agent_id)
			 SELECT ?, id, agent_id FROM entities WHERE id = ?`,
		).run(memoryId, entityId);
	});
}

function seedMentions(entityId: string, count: number): void {
	for (let i = 0; i < count; i++) {
		seedMemory(`${entityId}-memory-${i}`);
		seedMention(`${entityId}-memory-${i}`, entityId);
	}
}

describe("listKnowledgeEntities (issue #515)", () => {
	let dbPath = "";

	afterEach(async () => {
		await closeDbAccessor();
		if (dbPath) {
			const dir = join(dbPath, "..");
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		dbPath = "";
	});

	test("read scope hides classified entities before pagination and aggregate counts", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);
		seedEntity("scope-visible", "Visible");
		seedAspect("scope-aspect", "scope-visible", "details");
		const hidden = { reach: { kind: "own", agentId: "default" }, compartments: [], projects: null } as const;
		const scope = readerScope(hidden, memberPrincipal("reader"));
		const audience = readerScope({ ...hidden, compartments: [99] }, memberPrincipal("audience"));
		const params = { op: "entities", limit: 1, offset: 0 } as const;
		const before = await graphRead(scope, params);
		seedEntity("scope-hidden", "A hidden", { pinned: true });
		seedAttribute("scope-hidden-attribute", "scope-aspect");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("INSERT INTO compartments (id, key, created_at) VALUES (99, 'scope-test', '2026-11-25')").run();
			db.prepare("INSERT INTO classifications(id,name) VALUES('cls_scope','Scope')").run();
			db.prepare("INSERT INTO classification_audience VALUES('cls_scope','user','audience')").run();
			db.prepare("INSERT INTO compartment_members VALUES(99,'cls_scope')").run();
			db.prepare("UPDATE entities SET compartment_id = 99 WHERE id = 'scope-hidden'").run();
			db.prepare("UPDATE entity_attributes SET compartment_id = 99 WHERE id = 'scope-hidden-attribute'").run();
		});
		expect(await graphRead(scope, params)).toEqual(before);
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE entities SET name = 'Changed hidden', mentions = 900 WHERE id = 'scope-hidden'").run();
		});
		expect(await graphRead(scope, params)).toEqual(before);
		expect((await graphRead(audience, params)).map((item) => item.entity.id)).toEqual(["scope-hidden"]);
	});

	test("returns entities in the documented order (pinned, pinned_at, mentions, updated_at, name)", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-alpha", "Alpha", { updatedAt: "2026-01-01T00:00:00Z" });
		seedEntity("e-beta", "Beta", { updatedAt: "2026-02-01T00:00:00Z" });
		seedEntity("e-gamma", "Gamma", {
			pinned: true,
			pinnedAt: "2026-03-15T00:00:00Z",
			updatedAt: "2026-01-10T00:00:00Z",
		});
		seedMentions("e-alpha", 3);
		seedMentions("e-beta", 4);
		seedMentions("e-gamma", 1);

		const result = await graphRead(scope, {
			op: "entities",
			limit: 10,
			offset: 0,
		});

		expect(result.map((r) => r.entity.id)).toEqual(["e-gamma", "e-beta", "e-alpha"]);
	});

	test("counts aspects, attributes, constraints, and dependencies (incoming + outgoing) per entity", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-hub", "Hub", { mentions: 5 });
		seedEntity("e-leaf", "Leaf", { mentions: 1 });
		seedAspect("asp-1", "e-hub", "capability");
		seedAspect("asp-2", "e-hub", "dependency");
		seedAttribute("attr-1", "asp-1", { kind: "attribute", status: "active" });
		seedAttribute("attr-2", "asp-1", { kind: "attribute", status: "active" });
		seedAttribute("attr-3", "asp-1", { kind: "attribute", status: "superseded" });
		seedAttribute("attr-4", "asp-2", { kind: "constraint", status: "active" });
		seedDependency("dep-1", "e-hub", "e-leaf");
		seedDependency("dep-2", "e-leaf", "e-hub");

		const result = await graphRead(scope, {
			op: "entities",
			limit: 10,
			offset: 0,
		});

		const hub = result.find((r) => r.entity.id === "e-hub");
		expect(hub).toBeDefined();
		expect(hub?.aspectCount).toBe(2);
		expect(hub?.attributeCount).toBe(2);
		expect(hub?.constraintCount).toBe(1);
		expect(hub?.dependencyCount).toBe(2);
	});

	test("excludes archived graph rows from default list counts", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-active", "Active", { mentions: 5 });
		seedEntity("e-archived", "Archived", { mentions: 10 });
		seedAspect("asp-active", "e-active", "capability");
		seedAspect("asp-archived", "e-active", "retired");
		seedAttribute("attr-active", "asp-active", { kind: "attribute" });
		seedAttribute("constraint-archived-aspect", "asp-archived", { kind: "constraint" });
		seedDependency("dep-archived", "e-active", "e-archived");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE entities SET status = 'archived' WHERE id = ?").run("e-archived");
			db.prepare("UPDATE entity_aspects SET status = 'archived' WHERE id = ?").run("asp-archived");
		});

		const result = await graphRead(scope, {
			op: "entities",
			limit: 10,
			offset: 0,
		});

		expect(result.map((item) => item.entity.id)).toEqual(["e-active"]);
		expect(result[0]?.aspectCount).toBe(1);
		expect(result[0]?.attributeCount).toBe(1);
		expect(result[0]?.constraintCount).toBe(0);
		expect(result[0]?.dependencyCount).toBe(0);
	});

	test("dependency reads hide edges attached to archived endpoint entities", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-active", "Active");
		seedEntity("e-archived", "Archived");
		seedEntity("e-other", "Other");
		seedDependency("dep-hidden-target", "e-active", "e-archived");
		seedDependency("dep-hidden-source", "e-archived", "e-active");
		seedDependency("dep-visible-out", "e-active", "e-other");
		seedDependency("dep-visible-in", "e-other", "e-active");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE entities SET status = 'archived' WHERE id = ?").run("e-archived");
		});

		expect(
			(await graphRead(scope, { op: "links", entityId: "e-active", direction: "outgoing" })).map((dep) => dep.id),
		).toEqual(["dep-visible-out"]);
		expect(
			(await graphRead(scope, { op: "links", entityId: "e-active", direction: "incoming" })).map((dep) => dep.id),
		).toEqual(["dep-visible-in"]);
	});

	test("respects limit and offset pagination", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);
		for (let i = 0; i < 5; i++) {
			seedEntity(`e-${i}`, `Name-${4 - i}`, { updatedAt: "2026-01-01T00:00:00Z" });
			seedMentions(`e-${i}`, 5 - i);
		}

		const page1 = await graphRead(scope, { op: "entities", limit: 2, offset: 0 });
		const page2 = await graphRead(scope, { op: "entities", limit: 2, offset: 2 });

		expect(page1.map((r) => r.entity.id)).toEqual(["e-0", "e-1"]);
		expect(page2.map((r) => r.entity.id)).toEqual(["e-2", "e-3"]);
	});

	test("filters by type and query (canonical_name LIKE)", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-proj-1", "Muse", { entityType: "project" });
		seedEntity("e-proj-2", "XLNT", { entityType: "project" });
		seedEntity("e-concept-1", "Muse Pipeline", { entityType: "concept" });

		const projectsOnly = await graphRead(scope, {
			op: "entities",
			type: "project",
			limit: 10,
			offset: 0,
		});
		expect(projectsOnly.map((r) => r.entity.id).sort()).toEqual(["e-proj-1", "e-proj-2"]);

		const museMatches = await graphRead(scope, {
			op: "entities",
			query: "muse",
			limit: 10,
			offset: 0,
		});
		expect(museMatches.map((r) => r.entity.id).sort()).toEqual(["e-concept-1", "e-proj-1"]);

		seedEntity("literal", "a_b");
		seedEntity("near", "aXb");
		const literal = await graphRead(scope, {
			op: "entities",
			query: "a_b",
			limit: 10,
			offset: 0,
		});
		expect(literal.map((row) => row.entity.id)).toEqual(["literal"]);
	});

	test("agent scoping isolates entities across agent_id values", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-main", "Main-scoped", { agentId: "main" });
		seedEntity("e-def", "Default-scoped", { agentId: "default" });

		const mainScope = await graphRead(owned("main"), { op: "entities", limit: 10, offset: 0 });
		const defaultScope = await graphRead(scope, { op: "entities", limit: 10, offset: 0 });

		expect(mainScope.map((r) => r.entity.id)).toEqual(["e-main"]);
		expect(defaultScope.map((r) => r.entity.id)).toEqual(["e-def"]);
	});

	test("an organization-wide read does not depend on the default agent", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);
		seedAgent("company", "isolated");
		seedEntity("e-company", "Company", { agentId: "company" });
		seedEntity("e-retired", "Retired");
		const member = memberPrincipal("reader");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE organization SET organization_agent_id = 'company' WHERE id = 1").run();
			db.prepare("UPDATE agents SET archived_at = '2026-11-25' WHERE id = 'default'").run();
		});
		const all = readerScope({ reach: { kind: "all" }, compartments: [], projects: null }, member);
		const ids = (await graphRead(all, { op: "entities", limit: 50, offset: 0 })).map((item) => item.entity.id);
		expect(ids).toContain("e-company");
		expect(ids).not.toContain("e-retired");
		await expect(
			graphRead(readerScope({ ...all, reach: { kind: "own", agentId: "default" } }, member), { op: "stats" }),
		).rejects.toThrow("not_found");
	});

	test("unscoped workspace totals are refused to a signed-in reader", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);
		seedEntity("e-one", "One");
		expect((await graphRead(scope, { op: "workspaceStats", agentId: "default" })).entityCount).toBe(1);
		const own = { reach: { kind: "own", agentId: "default" }, compartments: [], projects: null } as const;
		await expect(
			graphRead(readerScope(own, memberPrincipal("reader")), { op: "workspaceStats", agentId: "default" }),
		).rejects.toThrow("permission");
	});

	test("evidence survives a quote that was cut inside a surrogate pair", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);
		seedEntity("e-cut", "Cut");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE entities SET proposal_evidence = ? WHERE id = 'e-cut'").run(
				String.raw`[{"quote":"cut \ud83d"},{"quote":"whole \ud83d\ude00 \\ud83d"}]`,
			);
		});
		const detail = await graphRead(scope, { op: "entity", id: "e-cut" });
		expect(detail?.entity.proposalEvidence).toEqual([
			{ quote: "cut \ufffd" },
			{ quote: String.raw`whole ${"\u{1f600}"} \ud83d` },
		]);
	});

	test("entity alias archive is scoped to the owning entity", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-signet", "Signet");
		seedEntity("e-other", "Other");
		const created = await applyOntologyOperation(getDbAccessor(), {
			author: { userId: null, credential: "system" },
			agentId: "default",
			actor: "test",
			operation: "create_entity_alias",
			payload: { entity_id: "e-signet", alias: "SignetAI", source: "test" },
		});
		const aliasId = created.result?.aliasId as string;
		expect(aliasId).toBeTruthy();

		await expect(
			applyOntologyOperation(getDbAccessor(), {
				author: { userId: null, credential: "system" },
				agentId: "default",
				actor: "test",
				operation: "archive_entity_alias",
				payload: { entity_id: "e-other", alias_id: aliasId },
			}),
		).rejects.toThrow();
		expect(await graphRead(scope, { op: "aliases", entityId: "e-signet", status: "active" })).toHaveLength(1);

		const archived = await applyOntologyOperation(getDbAccessor(), {
			author: { userId: null, credential: "system" },
			agentId: "default",
			actor: "test",
			operation: "archive_entity_alias",
			payload: { entity_id: "e-signet", alias_id: aliasId },
		});
		expect(archived.result?.archived).toBe(true);
		expect(await graphRead(scope, { op: "aliases", entityId: "e-signet", status: "active" })).toHaveLength(0);
	});

	test("builds a bounded constellation graph without loading every graph row", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-hub", "Hub", { entityType: "project", mentions: 10 });
		seedEntity("e-leaf", "Leaf", { entityType: "person", mentions: 9 });
		seedEntity("e-hidden", "Hidden", { entityType: "project", mentions: 0 });
		seedEntity("e-topic", "Noisy Topic", { entityType: "topic", mentions: 99, pinned: true });
		seedEntity("e-semantic", "Semantic Artifact", { entityType: "artifact", mentions: 0 });
		seedAspect("asp-hub-a", "e-hub", "alpha");
		seedAspect("asp-hub-b", "e-hub", "beta");
		seedAspect("asp-hidden", "e-hidden", "hidden");
		seedAspect("asp-topic", "e-topic", "topic");
		seedAspect("asp-semantic", "e-semantic", "details");
		seedAttribute("attr-hub-a-1", "asp-hub-a", { content: "important alpha", memoryId: "mem-a" });
		seedAttribute("attr-hub-a-2", "asp-hub-a", { content: "less important alpha" });
		seedAttribute("attr-hidden", "asp-hidden", { content: "hidden attr" });
		seedAttribute("attr-semantic", "asp-semantic", { content: "derived from episodic evidence" });
		seedDependency("dep-visible", "e-hub", "e-leaf", { strength: 0.9 });
		seedDependency("dep-hidden", "e-hub", "e-hidden", { strength: 0.8 });
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`UPDATE entity_attributes
				 SET version = 2,
				     version_root_id = 'attr-hub-a-root',
				     previous_attribute_id = 'attr-hub-a-0',
				     group_key = 'general',
				     claim_key = 'alpha_claim',
				     source_kind = 'transcript',
				     source_path = 'sessions/alpha.jsonl',
				     proposal_id = 'proposal-applied-alpha',
				     proposal_evidence = '[{"kind":"memory","id":"mem-a"}]'
				 WHERE id = 'attr-hub-a-1'`,
			).run();
			db.prepare(
				`INSERT INTO ontology_proposals
				 (id, agent_id, operation, status, payload, confidence, rationale, evidence, source_kind, source_path, created_at, updated_at)
				 VALUES (?, 'default', 'add_claim_value', 'pending', ?, 0.91, 'needs alpha claim', ?, 'transcript',
				         'sessions/alpha.jsonl', '2026-05-16T12:00:00Z', '2026-05-16T12:00:00Z')`,
			).run(
				"proposal-pending-alpha",
				JSON.stringify({ entity: "Hub", aspect: "alpha", claim_key: "alpha_claim", value: "important alpha" }),
				JSON.stringify([{ kind: "memory", id: "mem-a" }]),
			);
			db.prepare(
				`INSERT INTO ontology_proposals
				 (id, agent_id, operation, status, payload, confidence, rationale, evidence, created_at, updated_at, applied_at)
				 VALUES (?, 'default', 'add_claim_value', 'applied', ?, 0.82, 'already applied', '[]',
				         datetime('now'), datetime('now'), datetime('now'))`,
			).run("proposal-recent-applied", JSON.stringify({ entity: "Hub" }));
			db.exec(`
				CREATE TABLE IF NOT EXISTS dreaming_state (
					agent_id TEXT PRIMARY KEY,
					tokens_since_last_pass INTEGER NOT NULL DEFAULT 0,
					consecutive_failures INTEGER NOT NULL DEFAULT 0,
					last_pass_at TEXT,
					last_pass_id TEXT,
					last_pass_mode TEXT
				);
				CREATE TABLE IF NOT EXISTS dreaming_passes (
					id TEXT PRIMARY KEY,
					agent_id TEXT NOT NULL,
					mode TEXT NOT NULL,
					status TEXT NOT NULL,
					started_at TEXT NOT NULL,
					completed_at TEXT,
					mutations_applied INTEGER,
					mutations_skipped INTEGER,
					mutations_failed INTEGER,
					created_at TEXT NOT NULL
				);
			`);
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token, captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('default', 'sessions/dashboard.md', 'dashboard-sha', 'transcript', 'dashboard-session', 'dashboard-token',
				         '2026-05-16T13:01:00Z',
				         '2026-05-16T13:01:00Z', 'dashboard episodic evidence', '2026-05-16T13:01:00Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO dreaming_state
				 (agent_id, tokens_since_last_pass, consecutive_failures, last_pass_at, last_pass_id, last_pass_mode)
				 VALUES ('default', 2400, 0, '2026-05-16T13:00:00Z', 'dream-alpha', 'incremental')`,
			).run();
			db.prepare(
				`INSERT INTO dreaming_passes
				 (id, agent_id, mode, status, started_at, completed_at, mutations_applied, mutations_skipped, mutations_failed, created_at)
				 VALUES ('dream-alpha', 'default', 'incremental', 'completed', '2026-05-16T12:50:00Z',
				         '2026-05-16T13:00:00Z', 3, 1, 0, '2026-05-16T12:50:00Z')`,
			).run();
		});

		const realBacklog = await getDreamingEpisodicTokenBacklog(getDbAccessor(), "default");
		{
			const { getDreamingEpisodicTokenBacklogCached, recordDreamingEpisodicTokenBacklog } = await import(
				"../../dreaming/passes/token-cache"
			);
			recordDreamingEpisodicTokenBacklog("default", 0);
			const maintenance = {
				dreamingEpisodicBacklog: async () => 123,
			};
			await getDreamingEpisodicTokenBacklog(getDbAccessor(), "default", maintenance as never);
			if (getDreamingEpisodicTokenBacklogCached("default") !== 123) {
				throw new Error("owner-maintenance branch did not record the backlog mirror");
			}
			recordDreamingEpisodicTokenBacklog("default", realBacklog);
		}
		const source = getDbAccessor().withReadDb(
			(db) =>
				searchEpisodicSources(db, {
					agentId: "default",
					query: "",
					excludeDelivered: true,
					limit: 50,
				})[0],
		);
		if (source === undefined) throw new Error("test fixture did not create an episodic source");
		const graph = await getKnowledgeGraphForConstellation(getDbAccessor(), "default", {
			limit: 2,
			maxAspectsPerEntity: 1,
			maxAttributesPerAspect: 1,
			dependencyLimit: 10,
		});

		expect(graph.entities.map((entity) => entity.id)).toEqual(["e-topic", "e-hub"]);
		expect(graph.entities[1].aspects.map((aspect) => aspect.id)).toEqual(["asp-hub-a"]);
		expect(graph.entities[1].aspects[0].attributes.map((attr) => attr.id)).toEqual(["attr-hub-a-1"]);
		expect(graph.entities[1].aspects[0].attributes[0].version).toBe(2);
		expect(graph.entities[1].aspects[0].attributes[0].proposalId).toBe("proposal-applied-alpha");
		expect(graph.entities[1].aspects[0].attributes[0].proposalEvidenceCount).toBe(1);
		expect(graph.dependencies).toEqual([]);
		expect(graph.proposals.map((proposal) => proposal.id)).toContain("proposal-pending-alpha");
		expect(graph.proposals[0]?.targetEntityId).toBe("e-hub");
		expect(graph.proposals[0]?.targetAspectName).toBe("alpha");
		expect(graph.metadata.proposals.pending).toBe(1);
		expect(graph.metadata.proposals.appliedRecent).toBe(1);
		expect(graph.metadata.dreaming.episodicTokensPending).toBe(countTokens(renderDreamingEvidence(source)));
		expect(graph.metadata.dreaming.latestPass?.mutationsApplied).toBe(3);
	});

	test("includes zero-mention semantic entities regardless of their entity type", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-artifact", "Research Report", { entityType: "artifact", mentions: 0 });
		seedEntity("e-source", "Source note", { entityType: "source_document", mentions: 0 });
		seedAspect("asp-artifact", "e-artifact", "findings");
		seedAspect("asp-source", "e-source", "source metadata");
		seedAttribute("attr-artifact", "asp-artifact", { content: "The report supports the current plan." });

		const graph = await getKnowledgeGraphForConstellation(getDbAccessor(), "default");

		expect(graph.entities).toHaveLength(1);
		expect(graph.entities[0]).toMatchObject({ id: "e-artifact", entityType: "artifact" });
		expect(graph.entities[0]?.aspects[0]?.attributes[0]?.content).toBe("The report supports the current plan.");
	});

	test("includes source documents that Dreaming claims cite", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		const notePath = "references/ai-stack/kimi-k3.md";
		seedEntity("e-source", "Kimi K3 note", { entityType: "source_document", mentions: 0 });
		seedEntity("e-uncited", "Uncited note", { entityType: "source_document", mentions: 0 });
		seedEntity("e-folder", "AI stack", { entityType: "source_folder", mentions: 0 });
		seedEntity("e-model", "Kimi K3", { entityType: "concept", mentions: 0 });
		getDbAccessor().withWriteTx((db) => {
			const stamp = db.prepare(
				"UPDATE entities SET source_id = 'obsidian-source', source_kind = 'source_obsidian_markdown', source_path = ?, source_root = '/vault' WHERE id = ?",
			);
			stamp.run(notePath, "e-source");
			stamp.run("references/ai-stack/uncited.md", "e-uncited");
			stamp.run(notePath, "e-folder");
		});
		seedAspect("asp-model", "e-model", "capabilities");
		seedAttribute("attr-model-claim", "asp-model", {
			content: "Kimi K3 is described as a frontier model.",
			sourceId: "obsidian-source",
			sourceKind: "source_obsidian_markdown",
			sourcePath: notePath,
			sourceRoot: "dreaming",
		});
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO epistemic_assertions
				 (id, agent_id, subject_entity_id, claim_attribute_id, predicate, content, normalized_content,
				  speaker, asserted_at, confidence, evidence, source_kind, source_id, source_path, source_root)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				"assertion-source-claim",
				"default",
				"e-model",
				"attr-model-claim",
				"observed",
				"The note observes frontier intelligence.",
				"the note observes frontier intelligence",
				"Obsidian note",
				"2026-05-16T13:00:00Z",
				0.91,
				JSON.stringify([{ kind: "source", id: "obsidian-source" }]),
				"source_obsidian_markdown",
				"obsidian-source",
				notePath,
				"dreaming",
			);
			db.prepare(
				`INSERT INTO entity_dependencies
				 (id, source_entity_id, target_entity_id, agent_id, dependency_type, strength, confidence, reason,
				  created_at, updated_at)
				 VALUES ('dep-note', 'e-folder', 'e-source', 'default', 'contains', 1, 1, 'folder contains note',
				  datetime('now'), datetime('now'))`,
			).run();
		});

		const graph = await getKnowledgeGraphForConstellation(getDbAccessor(), "default", {
			limit: 10,
			maxAspectsPerEntity: 1,
			maxAttributesPerAspect: 1,
		});

		expect(graph.entities.map((entity) => entity.id).sort()).toEqual(["e-model", "e-source"]);
		expect(graph.entities.find((entity) => entity.id === "e-source")).toMatchObject({
			sourceId: "obsidian-source",
			sourceKind: "source_obsidian_markdown",
			sourcePath: notePath,
			aspects: [],
		});
		expect(graph.assertions).toMatchObject([
			{
				id: "assertion-source-claim",
				subjectEntityId: "e-model",
				claimAttributeId: "attr-model-claim",
				predicate: "observed",
				confidence: 0.91,
				sourcePath: notePath,
				evidenceCount: 1,
			},
		]);
	});

	test("orders equal-strength dependencies deterministically at the cap", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-source", "Source");
		seedEntity("e-target", "Target");
		seedDependency("dep-z", "e-source", "e-target", { type: "z-link", strength: 0.8 });
		seedDependency("dep-a", "e-source", "e-target", { type: "a-link", strength: 0.8 });

		const graph = await getKnowledgeGraphForConstellation(getDbAccessor(), "default", {
			limit: 10,
			dependencyLimit: 1,
		});

		expect(graph.dependencies).toMatchObject([
			{
				sourceEntityId: "e-source",
				targetEntityId: "e-target",
				dependencyType: "a-link",
			},
		]);
	});

	test("constellation includes shared-agent graph rows for the current view", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedAgent("default", "shared");
		seedAgent("noam", "shared");
		seedAgent("private-agent", "isolated");
		seedEntity("e-default", "Default Entity", { agentId: "default", entityType: "project", mentions: 5 });
		seedEntity("e-noam", "Noam Entity", { agentId: "noam", entityType: "person", mentions: 4 });
		seedEntity("e-private", "Private Entity", { agentId: "private-agent", entityType: "project", mentions: 9 });
		seedAspect("asp-noam", "e-noam", "shared aspect", "noam");
		seedAttribute("attr-noam", "asp-noam", { agentId: "noam", content: "shared attribute" });
		seedDependency("dep-shared", "e-default", "e-noam", { agentId: "noam", strength: 0.9 });

		const graph = await getKnowledgeGraphForConstellation(getDbAccessor(), "default", {
			limit: 10,
			maxAspectsPerEntity: 2,
			maxAttributesPerAspect: 2,
			dependencyLimit: 10,
		});

		expect(graph.entities.map((entity) => entity.id)).toEqual(["e-default", "e-noam"]);
		expect(graph.entities.map((entity) => entity.id)).not.toContain("e-private");
		const noamEntity = graph.entities.find((entity) => entity.id === "e-noam");
		expect(noamEntity?.aspects[0]?.attributes[0]?.id).toBe("attr-noam");
		expect(graph.dependencies.map((dependency) => dependency.sourceEntityId)).toEqual(["e-default"]);
	});
});

describe("getKnowledgeEntityDetail (issue #515)", () => {
	let dbPath = "";

	afterEach(async () => {
		await closeDbAccessor();
		if (dbPath) {
			const dir = join(dbPath, "..");
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		dbPath = "";
	});

	test("returns incoming + outgoing dependency counts independently", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-hub", "Hub");
		seedEntity("e-a", "A");
		seedEntity("e-b", "B");
		seedEntity("e-c", "C");
		seedDependency("dep-out-1", "e-hub", "e-a");
		seedDependency("dep-out-2", "e-hub", "e-b");
		seedDependency("dep-in-1", "e-c", "e-hub");

		const detail = await graphRead(scope, { op: "entity", id: "e-hub" });
		expect(detail).not.toBeNull();
		expect(detail?.outgoingDependencyCount).toBe(2);
		expect(detail?.incomingDependencyCount).toBe(1);
		expect(detail?.dependencyCount).toBe(3);
	});

	test("releases every saturated detail lease before nested structural reads (#1758)", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);
		seedEntity("e-hub", "Hub");

		const accessor = getDbAccessor();
		let entered = 0;
		let releaseCallbacks = (): void => {};
		let resolveAllEntered = (): void => {};
		const callbackGate = new Promise<void>((resolve) => {
			releaseCallbacks = resolve;
		});
		const allEntered = new Promise<void>((resolve) => {
			resolveAllEntered = resolve;
		});
		const requests = Array.from({ length: MAX_READ_CONNECTIONS }, (_, index) =>
			accessor.withReadDbAsync(
				async (db) => {
					db.prepare("SELECT ? AS entity_id").get(index);
					entered += 1;
					if (entered === MAX_READ_CONNECTIONS) resolveAllEntered();
					await callbackGate;
					return await accessor.withReadDbAsync((innerDb) => innerDb.prepare("SELECT 1 AS structural_density").get(), {
						operation: "db:knowledge.structural-density.read",
					});
				},
				{ operation: "db:knowledge.entity-detail.read" },
			),
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		let pressureVerified = false;
		try {
			await Promise.race([
				allEntered,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("detail callbacks did not saturate the read pool")), 2_000);
				}),
			]);
			expect(accessor.getReadPressure()).toMatchObject({
				activeLeases: 0,
				queued: 0,
				maxConnections: MAX_READ_CONNECTIONS,
			});
			pressureVerified = true;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			releaseCallbacks();
			if (!pressureVerified) accessor.close();
			await Promise.allSettled(requests);
		}
		await expect(Promise.all(requests)).resolves.toHaveLength(MAX_READ_CONNECTIONS);
	});

	test("returns null for unknown entity id", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		const detail = await graphRead(scope, { op: "entity", id: "does-not-exist" });
		expect(detail).toBeNull();
	});

	test("answers the Dreaming graph reads that queue behind a long owner job", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);
		seedEntity("e-hub", "Hub");
		seedEntity("e-leaf", "Leaf");
		seedAspect("asp-hub", "e-hub", "Configuration");
		seedAttribute("attr-hub", "asp-hub");
		seedDependency("dep-hub-leaf", "e-hub", "e-leaf");

		const owner = await getDbOwner();
		const longJob = owner.submit(
			{ kind: "sleep", durationMs: 2_500 },
			{ operation: "test.long-owner-job", lane: "write", deadlineMs: 10_000 },
		);

		const reads = await Promise.allSettled([
			graphRead(scope, { op: "entities", limit: 10, offset: 0 }),
			graphRead(scope, { op: "entity", id: "e-hub" }),
			graphRead(scope, { op: "aspects", entityId: "e-hub" }),
			graphRead(scope, { op: "links", entityId: "e-hub", direction: "both" }),
			graphRead(scope, {
				op: "attributes",
				entityId: "e-hub",
				aspectId: "asp-hub",
				kind: "attribute",
				status: "active",
				limit: 10,
				offset: 0,
			}),
		]);
		await longJob.result;

		expect(reads.flatMap((read) => (read.status === "rejected" ? [String(read.reason)] : []))).toEqual([]);
	});
});

describe("getKnowledgeStats (issue #515)", () => {
	let dbPath = "";

	afterEach(async () => {
		await closeDbAccessor();
		if (dbPath) {
			const dir = join(dbPath, "..");
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		dbPath = "";
	});

	test("counts memories linked to agent-scoped entities via memory_entity_mentions", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-def-1", "DefOne", { agentId: "default" });
		seedEntity("e-def-2", "DefTwo", { agentId: "default" });
		seedEntity("e-main", "MainOne", { agentId: "main" });

		seedMemory("m1");
		seedMemory("m2");
		seedMemory("m3", "main");
		seedMention("m1", "e-def-1");
		seedMention("m2", "e-def-1");
		seedMention("m2", "e-def-2");
		seedMention("m3", "e-main");

		const defaultStats = await graphRead(scope, { op: "stats" });
		expect(defaultStats.entityCount).toBe(2);
		expect(defaultStats.unassignedMemoryCount).toBe(2);

		const mainStats = await graphRead(owned("main"), { op: "stats" });
		expect(mainStats.entityCount).toBe(1);
		expect(mainStats.unassignedMemoryCount).toBe(1);
	});

	test("ignores soft-deleted memories", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-def-1", "DefOne", { agentId: "default" });
		seedMemory("m1");
		seedMention("m1", "e-def-1");

		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memories SET is_deleted = 1 WHERE id = ?").run("m1");
		});

		const stats = await graphRead(scope, { op: "stats" });
		expect(stats.unassignedMemoryCount).toBe(0);
	});

	test("excludes archived graph rows from stats and coverage", async () => {
		dbPath = makeDbPath();
		await initTestDbAccessor(dbPath);

		seedEntity("e-active", "Active", { agentId: "default" });
		seedEntity("e-archived", "Archived", { agentId: "default" });
		seedAspect("asp-active", "e-active", "capability");
		seedAspect("asp-archived", "e-active", "retired");
		seedAttribute("attr-active", "asp-active", { memoryId: "m-active" });
		seedAttribute("claim-active", "asp-active", { kind: "claim", sourcePath: "vault/active.md" });
		seedAttribute("attr-archived-aspect", "asp-archived", { memoryId: "m-archived-aspect" });
		seedDependency("dep-archived-target", "e-active", "e-archived");
		seedMemory("m-active");
		seedMemory("m-archived-entity");
		seedMention("m-active", "e-active");
		seedMention("m-archived-entity", "e-archived");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE entities SET status = 'archived' WHERE id = ?").run("e-archived");
			db.prepare("UPDATE entity_aspects SET status = 'archived' WHERE id = ?").run("asp-archived");
		});

		const stats = await graphRead(scope, { op: "stats" });
		expect(stats.entityCount).toBe(1);
		expect(stats.aspectCount).toBe(1);
		expect(stats.attributeCount).toBe(1);
		expect(stats.claimCount).toBe(1);
		expect(stats.dependencyCount).toBe(0);
		expect(stats.unassignedMemoryCount).toBe(0);
		expect(stats.coveragePercent).toBe(100);
	});
});
