import { openConnection, runMigrations } from "@signet/core-binding";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { closeDbOwner, getDbOwner } from "../../db/owner/runtime";
import { buildEntityGraph, clusterEntities } from "../../ontology/graph/community-detection";
import { knowledgeReadDb } from "../../ontology/graph/hygiene";
import { walkImpact } from "../../ontology/graph/impact";
import { constructContextBlocksViaOwner } from "../context/construction";
import type { ReadScope } from "../scope/read-scope";
import { expandKnowledgeGraphViaOwner } from "./knowledge-expansion";
import { type TraversalConfig, invalidateTraversalCache, traverseKnowledgeGraphViaOwner } from "./traversal";

const SCOPE: ReadScope = { reach: { kind: "own", agentId: "a" }, compartments: "all", projects: null };
const NOW = "2026-12-01T00:00:00.000Z";
const SOURCES = ["s1", "s2"] as const;
const ACTIVE_PER_SOURCE = 10;

function config(maxBranching: number, maxDependencyHops: number): TraversalConfig {
	return {
		readScope: SCOPE,
		maxAspectsPerEntity: 10,
		maxAttributesPerAspect: 10,
		maxDependencyHops,
		minDependencyStrength: 0.3,
		maxBranching,
		maxTraversalPaths: 500,
		minConfidence: 0.5,
		timeoutMs: 30_000,
	};
}

function followable(source: string): string[] {
	return Array.from({ length: ACTIVE_PER_SOURCE }, (_, index) => `${source}-active-${index}`);
}

type Followed = (source: string) => Promise<string[]>;

const grouped = new Map<string, string[]>();
let groupedEntities: string[] = [];

async function traversed(sources: readonly string[], maxBranching: number): Promise<Set<string>> {
	invalidateTraversalCache();
	const result = await traverseKnowledgeGraphViaOwner(sources, await getDbOwner(), "a", config(maxBranching, 10));
	expect(result.error).toBeUndefined();
	return new Set([...result.memoryIds].map((id) => id.slice("m-".length)));
}

const readers: ReadonlyArray<{ readonly name: string; readonly cap: number; readonly followed: Followed }> = [
	{
		name: "traversal",
		cap: 2,
		followed: async (source) => [...(await traversed(SOURCES, 2))].filter((id) => id.startsWith(`${source}-`)),
	},
	{
		name: "constructed context",
		cap: 8,
		followed: async (source) => {
			const snapshot = await constructContextBlocksViaOwner(
				await getDbOwner(),
				"a",
				SOURCES,
				10,
				undefined,
				true,
				SCOPE,
			);
			const block = snapshot.blocks.find((candidate) => candidate.provenance.entityId === source);
			return [...(block?.provenance.dependencyEntityIds ?? [])];
		},
	},
	{
		name: "knowledge expansion",
		cap: 3,
		followed: async (source) => {
			const expansion = await expandKnowledgeGraphViaOwner(await getDbOwner(), {
				primaryEntityId: source,
				agentId: "a",
				maxTokens: 0,
				traversalConfig: config(4, 3),
				traversal: {
					memoryIds: new Set(),
					memoryScores: new Map(),
					memoryPaths: new Map(),
					constraints: [],
					entityCount: 0,
					timedOut: false,
					activeAspectIds: [],
					focalEntityIds: [source],
				},
			});
			return expansion.dependencies.map((dependency) => dependency.target);
		},
	},
	{
		name: "downstream impact",
		cap: ACTIVE_PER_SOURCE,
		followed: async (source) => {
			const result = await walkImpact(getDbAccessor(), {
				entityId: source,
				agentId: "a",
				direction: "downstream",
				maxDepth: 1,
				timeoutMs: 30_000,
			});
			return result.impact.flatMap((layer) => layer.entities.map((entity) => entity.id));
		},
	},
	{
		name: "community grouping",
		cap: ACTIVE_PER_SOURCE,
		followed: async (source) => grouped.get(source) ?? [],
	},
];

describe("followable graph links", () => {
	let dir = "";

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-links-"));
		const path = join(dir, "memories.db");
		await initTestDbAccessor(path);
		await closeDbAccessor();
		await closeDbOwner();
		const db = openConnection(path, { networkFilesystem: false, now: NOW });
		db.transaction(() => {
			const entity = (id: string, status: string, community: string | null = "c1"): void => {
				db.prepare(
					`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, status, community_id, mentions, created_at, updated_at)
					 VALUES (?, ?, ?, 'project', 'a', ?, ?, 1, ?, ?)`,
				).run(id, id, id, status, community, NOW, NOW);
				db.prepare(
					`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
					 VALUES (?, ?, 'a', 'overview', 'overview', 1.0, ?, ?)`,
				).run(`asp-${id}`, id, NOW, NOW);
				if (id.startsWith("s") && !id.includes("-")) {
					db.prepare(
						`INSERT INTO entity_attributes (id, aspect_id, agent_id, memory_id, kind, content, normalized_content, importance, status, created_at, updated_at)
						 VALUES (?, ?, 'a', NULL, 'attribute', ?, ?, 0.5, 'active', ?, ?)`,
					).run(`at-${id}`, `asp-${id}`, `about ${id}`, `about ${id}`, NOW, NOW);
					return;
				}
				db.prepare(
					`INSERT INTO memories (id, content, type, agent_id, importance, is_deleted, created_at, updated_at, updated_by)
					 VALUES (?, ?, 'fact', 'a', 0.5, 0, ?, ?, 'test')`,
				).run(`m-${id}`, `memory ${id}`, NOW, NOW);
				db.prepare(
					`INSERT INTO entity_attributes (id, aspect_id, agent_id, memory_id, kind, content, normalized_content, importance, status, created_at, updated_at)
					 VALUES (?, ?, 'a', ?, 'attribute', ?, ?, 0.5, 'active', ?, ?)`,
				).run(`at-${id}`, `asp-${id}`, `m-${id}`, `about ${id}`, `about ${id}`, NOW, NOW);
			};
			const link = (source: string, target: string, strength: number, status: string, agent = "a"): void => {
				db.prepare(
					`INSERT INTO entity_dependencies (id, source_entity_id, target_entity_id, agent_id, dependency_type, strength, confidence, status, created_at, updated_at)
					 VALUES (?, ?, ?, ?, 'uses', ?, 1.0, ?, ?, ?)`,
				).run(`${source}>${target}`, source, target, agent, strength, status, NOW, NOW);
			};
			for (const agent of ["a", "b"]) {
				db.prepare("INSERT OR IGNORE INTO agents (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
					agent,
					agent,
					NOW,
					NOW,
				);
			}
			for (const [rank, source] of SOURCES.entries()) {
				entity(source, "active");
				const base = 0.9 - rank * 0.2;
				for (const [index, target] of followable(source).entries()) {
					entity(target, "active");
					link(source, target, base - index * 0.01, "active");
				}
				entity(`${source}-archived-link`, "active");
				link(source, `${source}-archived-link`, 0.99, "archived");
				entity(`${source}-archived-entity`, "archived");
				link(source, `${source}-archived-entity`, 0.98, "active");
				entity(`${source}-other-agent`, "active");
				link(source, `${source}-other-agent`, 0.97, "active", "b");
			}
			entity("tied", "active", null);
			for (const target of ["tied-c", "tied-b", "tied-a"]) {
				entity(target, "active", null);
				link("tied", target, 0.6, "active");
			}
			entity("retired", "archived", null);
			entity("retired-target", "active", null);
			link("retired", "retired-target", 0.9, "active");
			db.prepare("UPDATE entity_attributes SET memory_id = 'm-s1-active-0' WHERE id = 'at-s1'").run();
			db.prepare("UPDATE entity_dependencies SET aspect_id = 'asp-s1' WHERE id = 's1>s1-active-9'").run();
			db.prepare(
				`INSERT INTO entity_communities (id, agent_id, name, cohesion, member_count, created_at, updated_at)
				 VALUES ('c1', 'a', 'one', 0, 0, ?, ?)`,
			).run(NOW, NOW);
		})();
		const graph = buildEntityGraph(db, "a");
		for (const source of SOURCES) grouped.set(source, graph.neighbors(source));
		groupedEntities = graph.nodes();
		db.close();
		await initTestDbAccessor(path);
	});

	afterAll(async () => {
		await closeDbAccessor();
		await closeDbOwner();
		rmSync(dir, { recursive: true, force: true });
	});

	test.each(readers.map((reader) => [reader.name, reader] as const))(
		"%s follows only active links between active entities, capped per source",
		async (_name, reader) => {
			for (const source of SOURCES) {
				expect((await reader.followed(source)).sort()).toEqual(followable(source).slice(0, reader.cap).sort());
			}
		},
	);

	test("traversal breaks equal scores by link id", async () => {
		expect([...(await traversed(["tied"], 2))].sort()).toEqual(["tied", "tied-a", "tied-b"]);
	});

	test("impact follows only active links in both directions", async () => {
		const reached = async (entityId: string, direction: "upstream" | "downstream") => {
			const result = await walkImpact(getDbAccessor(), {
				entityId,
				agentId: "a",
				direction,
				maxDepth: 1,
				timeoutMs: 30_000,
			});
			return result.impact.flatMap((layer) => layer.entities.map((entity) => entity.id));
		};
		expect(await reached("s1-active-0", "upstream")).toEqual(["s1"]);
		expect(await reached("s1-archived-link", "upstream")).toEqual([]);
		expect(await reached("s1-other-agent", "upstream")).toEqual([]);
		expect(await reached("retired-target", "upstream")).toEqual([]);
		expect(await reached("retired", "downstream")).toEqual([]);
	});

	test("constructed context applies scope and filter values in order", async () => {
		const dependencies = async (allowUnlinked: boolean) => {
			const { blocks } = await constructContextBlocksViaOwner(
				await getDbOwner(),
				"a",
				["s1"],
				10,
				{ sql: " AND m.content = ?", args: ["memory s1-active-0"] },
				allowUnlinked,
				{ ...SCOPE, compartments: [77] },
			);
			return blocks[0]?.provenance.dependencyEntityIds ?? [];
		};
		expect(await dependencies(false)).toEqual(["s1-active-9"]);
		expect(await dependencies(true)).toHaveLength(8);
	});

	test("community grouping leaves archived entities out", () => {
		expect(groupedEntities).toContain("s1-active-0");
		expect(groupedEntities).toContain("s1-archived-link");
		expect(groupedEntities).not.toContain("s1-archived-entity");
		expect(groupedEntities).not.toContain("retired");
	});

	test("clustering clears the communities of an agent whose entities are all archived", () => {
		const db = openConnection(":memory:", { networkFilesystem: false, now: NOW });
		try {
			runMigrations(db);
			db.prepare("INSERT OR IGNORE INTO agents (id, name, created_at, updated_at) VALUES ('a', 'a', ?, ?)").run(
				NOW,
				NOW,
			);
			db.prepare(
				`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, status, community_id, created_at, updated_at)
				 VALUES ('gone', 'gone', 'gone', 'project', 'a', 'archived', 'old', ?, ?)`,
			).run(NOW, NOW);
			db.prepare(
				`INSERT INTO entity_communities (id, agent_id, name, cohesion, member_count, created_at, updated_at)
				 VALUES ('old', 'a', 'old', 0, 1, ?, ?)`,
			).run(NOW, NOW);
			expect(db.transaction(() => clusterEntities(db, "a"))()).toEqual({
				communities: 0,
				modularity: 0,
				quality: "fragmented",
				members: [],
			});
			expect(db.prepare("SELECT id FROM entity_communities").all()).toEqual([]);
			expect(db.prepare("SELECT community_id FROM entities").all()).toEqual([{ community_id: null }]);
		} finally {
			db.close();
		}
	});

	test("scoped community cohesion does not count links to archived entities", async () => {
		const scoped: ReadScope = { reach: { kind: "all" }, compartments: [], projects: null };
		const rows = await knowledgeReadDb(scoped).prepare("SELECT cohesion FROM entity_communities").all();
		const members = SOURCES.length * (ACTIVE_PER_SOURCE + 3);
		const links = SOURCES.length * ACTIVE_PER_SOURCE;
		expect(rows).toEqual([{ cohesion: (links * 2) / (members * (members - 1)) }]);
	});
});
