import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DreamingConfig } from "@signet/core";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { runDreamingAgentPass } from "../../dreaming/passes/dreaming";
import { applyDreamingOperations } from "../../dreaming/operations/operations";
import { DEFAULT_DREAMING_POLICIES } from "../../dreaming/passes/policies";
import {
	indexSourceArtifactStructure,
	indexSourceArtifactStructureAsync,
	purgeSourceArtifactStructure,
} from "./artifact-graph";
import { purgeSourceOwnedRows } from "./purge";
import { indexExternalMemoryArtifact } from "./memory-lineage";
import { txIngestEnvelope } from "../../../test-support/memory-fixture";
import { WriteProject } from "../../memory/write-project";

it("routes transcript source purge through the DB owner boundary", () => {
	const source = readFileSync(new URL("./purge.ts", import.meta.url), "utf8");
	expect(source).toContain("dbOwnerSourcePurge");
	expect(source).not.toContain("runWriteTxAsync");
});

const DREAMING_CONFIG: DreamingConfig = {
	enabled: true,
	tokenThreshold: 1,
	maxInterval: 6 * 60 * 60 * 1_000,
	maxInputTokens: 32_000,
	maxOutputTokens: 1_000,
	timeout: 30_000,
	backfillOnFirstRun: true,
	policies: DEFAULT_DREAMING_POLICIES,
};

function seedLegacyTranscriptMigrations(db: { prepare(sql: string): { run(): unknown } }): void {
	db.prepare(
		"INSERT OR IGNORE INTO source_import_migrations(agent_id) SELECT DISTINCT agent_id FROM source_import_files WHERE storage_state = 'legacy'",
	).run();
}

function legacyExportRecord(agentId: string): { readonly line: string; readonly bytes: number } {
	const line = JSON.stringify({
		id: `legacy-${agentId}`,
		source: "signet",
		harness: "hermes",
		agent_id: agentId,
		session_key: `legacy-session-${agentId}`,
		project: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message_count: 1,
		messages: [{ role: "user", content: `legacy transcript for ${agentId}` }],
	});
	return { line, bytes: Buffer.byteLength(line) };
}

describe("source artifact graph structure", () => {
	let dir = "";
	let previousSignetPath: string | undefined;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-source-artifact-graph-"));
		previousSignetPath = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = dir;
		mkdirSync(join(dir, "memory"), { recursive: true });
		await closeDbAccessor();
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
	});

	afterEach(async () => {
		await closeDbAccessor();
		if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = previousSignetPath;
		rmSync(dir, { recursive: true, force: true });
	});

	it("inherits classified source labels and artifact citations in structural rows", async () => {
		const agentId = "default";
		const sourceId = "classified-provider";
		const sourcePath = "notion://page/secret";
		getDbAccessor().withWriteTx((db) => {
			db.exec(
				"INSERT INTO classifications(id,name) VALUES('cls_source','Source'),('cls_agent','Agent'); INSERT INTO classification_assignments VALUES('source','classified-provider','default','cls_source','carol','now'),('agent','default','default','cls_agent','carol','now')",
			);
		});
		await indexExternalMemoryArtifact({
			author: { userId: "alice", credential: "session:alice" },
			agentId,
			sourceId,
			sourcePath,
			sourceKind: "source_notion_page",
			harness: "notion",
			content: "classified source text",
			sourceMtimeMs: Date.now(),
		});
		await indexSourceArtifactStructureAsync({
			agentId,
			sourceId,
			sourceKind: "source_notion_page",
			sourceRoot: "notion://root",
			sourcePath,
			content: "classified source text",
		});
		indexSourceArtifactStructure({
			agentId,
			sourceId,
			sourceKind: "source_notion_page",
			sourceRoot: "notion://root",
			sourcePath,
			content: "classified source text",
		});
		getDbAccessor().withReadDb((db) => {
			const artifact = db
				.prepare("SELECT compartment_id,author_user_id FROM memory_artifacts WHERE agent_id=? AND source_path=?")
				.get(agentId, sourcePath);
			const compartment = artifact?.compartment_id;
			expect(typeof compartment).toBe("number");
			expect(artifact?.author_user_id).toBe("alice");
			if (typeof compartment !== "number") throw new Error("missing artifact compartment");
			expect(db.prepare("SELECT count(*) n FROM compartment_members WHERE compartment_id=?").get(compartment)).toEqual({
				n: 2,
			});
			expect(
				db
					.prepare(
						`SELECT count(*) n FROM memory_artifacts_fts__c${compartment} WHERE memory_artifacts_fts__c${compartment} MATCH 'classified'`,
					)
					.get(),
			).toEqual({ n: 1 });
			for (const table of ["entities", "entity_dependencies"]) {
				const rows = db
					.prepare(`SELECT compartment_id FROM ${table} WHERE agent_id=? AND source_id=?`)
					.all(agentId, sourceId);
				expect(rows.length).toBeGreaterThan(0);
				for (const row of rows) expect(row).toEqual({ compartment_id: compartment });
			}
			const citations = db
				.prepare(
					"SELECT derived_kind,evidence_id FROM evidence_citations WHERE agent_id=? AND evidence_kind='artifact'",
				)
				.all(agentId);
			expect(citations).toContainEqual({ derived_kind: "entity", evidence_id: sourcePath });
			expect(citations).toContainEqual({ derived_kind: "dependency", evidence_id: sourcePath });
			expect(
				db.prepare("SELECT count(*) n FROM memory_artifacts_fts WHERE memory_artifacts_fts MATCH 'classified'").get(),
			).toEqual({ n: 0 });
		});
		purgeSourceArtifactStructure({ agentId, sourceId, sourcePath });
		getDbAccessor().withReadDb((db) => {
			expect(
				db
					.prepare(
						"SELECT count(*) n FROM evidence_citations WHERE agent_id=? AND evidence_kind='artifact' AND evidence_id=?",
					)
					.get(agentId, sourcePath),
			).toEqual({ n: 0 });
		});
	});

	it("projects provider artifacts into source topology without aspects, claims, or memories", () => {
		const result = indexSourceArtifactStructure({
			agentId: "default",
			sourceId: "discord:test",
			sourceKind: "source_discord_message",
			sourceRoot: "discord://source/discord:test",
			sourceParentPath: "discord://guild/123/channel/456",
			sourcePath: "discord://guild/123/channel/456/message/789",
			displayName: "Message 789",
			content:
				"# Message 789\n\nAuthor: alice\n\nSignet Discord source parity should preserve provider provenance for graph claims.\n\n## Attachments\n\nThe attachment metadata remains source-backed and purgeable by source id.\n",
		});

		expect(result.documentEntityId).toBeTruthy();
		expect(result.entitiesTouched).toBeGreaterThanOrEqual(3);
		expect(result.dependenciesTouched).toBe(1);

		const rows = getDbAccessor().withReadDb((db) => ({
			memories: (db.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count,
			doc: db
				.prepare(
					`SELECT entity_type, source_id, source_kind, source_path
					 FROM entities
					 WHERE agent_id = ? AND source_path = ?`,
				)
				.get("default", "discord://guild/123/channel/456/message/789") as Record<string, unknown>,
			attrs: db
				.prepare(
					`SELECT content, memory_id, source_id, source_kind, source_path
					 FROM entity_attributes
					 WHERE agent_id = ? AND source_path = ?
					 ORDER BY claim_key`,
				)
				.all("default", "discord://guild/123/channel/456/message/789") as Array<Record<string, unknown>>,
			deps: db
				.prepare(
					`SELECT dependency_type, source_id, source_path
					 FROM entity_dependencies
					 WHERE agent_id = ? AND source_path = ?`,
				)
				.all("default", "discord://guild/123/channel/456/message/789") as Array<Record<string, unknown>>,
		}));

		expect(rows.memories).toBe(0);
		expect(rows.doc.entity_type).toBe("source_document");
		expect(rows.doc.source_id).toBe("discord:test");
		expect(rows.doc.source_kind).toBe("source_discord_message");
		expect(rows.attrs).toEqual([]);
		expect(rows.deps).toEqual([
			{
				dependency_type: "contains",
				source_id: "discord:test",
				source_path: "discord://guild/123/channel/456/message/789",
			},
		]);
	});

	it("indexes generic source artifacts through the killable DB owner", async () => {
		const result = await indexSourceArtifactStructureAsync({
			agentId: "default",
			sourceId: "github:owner-boundary",
			sourceKind: "source_github_issue",
			sourceRoot: "github://repos/example/repo",
			sourceParentPath: "github://example/repo",
			sourcePath: "github://example/repo/issues/42",
			displayName: "Owner boundary issue",
			content: "# Owner boundary issue\n\nThis source artifact must be indexed by the isolated SQLite owner.\n",
		});
		expect(result.documentEntityId).toBeTruthy();
		const row = await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare("SELECT source_kind FROM entities WHERE agent_id = ? AND source_path = ?")
				.get("default", "github://example/repo/issues/42"),
		);
		expect(row).toEqual({ source_kind: "source_github_issue" });
	});
	it("purges transcript-import rows and staged data for every agent when scope is omitted", async () => {
		const oldOwner = process.env.SIGNET_DB_OWNER_WORKER;
		process.env.SIGNET_DB_OWNER_WORKER = "1";
		const sourceId = "shared-transcript-source";
		const stagedDirectory = join(dir, "imports", "transcripts", sourceId);
		mkdirSync(stagedDirectory, { recursive: true });
		const agents = ["agent-a", "agent-b"];
		for (const agentId of agents)
			writeFileSync(join(stagedDirectory, `${agentId}.jsonl`), `${legacyExportRecord(agentId).line}\n`);
		try {
			await getDbAccessor().withWriteTxAsync((db) => {
				for (const agentId of agents) {
					const suffix = agentId.slice(-1);
					const record = legacyExportRecord(agentId);
					db.prepare(
						"INSERT INTO source_import_jobs (id, kind, agent_id, schema_id, adapter_version, state, generation, lease_token) VALUES (?, 'import', ?, 'signet-export.v1', 1, 'queued', 3, ?)",
					).run(`shared-job-${suffix}`, agentId, `shared-lease-${suffix}`);
					db.prepare(
						"INSERT INTO source_import_files (id, job_id, source_id, agent_id, ordinal, name, managed_path, size_bytes, state) VALUES (?, ?, ?, ?, 0, 'source.jsonl', ?, ?, 'ready')",
					).run(
						`shared-file-${suffix}`,
						`shared-job-${suffix}`,
						sourceId,
						agentId,
						`imports/transcripts/${sourceId}/${agentId}.jsonl`,
						record.bytes + 1,
					);
					db.prepare(
						"INSERT INTO source_import_records (id, job_id, file_id, source_id, agent_id, ordinal, line_number, byte_offset, byte_length, raw_hash, status) VALUES (?, ?, ?, ?, ?, 1, 1, 0, ?, 'staged-hash', 'pending')",
					).run(
						`shared-record-${suffix}`,
						`shared-job-${suffix}`,
						`shared-file-${suffix}`,
						sourceId,
						agentId,
						record.bytes,
					);
				}
				seedLegacyTranscriptMigrations(db);
			});

			await purgeSourceOwnedRows({ sourceId });

			const rows = await getDbAccessor().withReadDbAsync((db) => ({
				jobs: db
					.prepare("SELECT agent_id, state, generation, lease_token FROM source_import_jobs ORDER BY agent_id")
					.all(),
				files: (db.prepare("SELECT COUNT(*) AS count FROM source_import_files").get() as { count: number }).count,
				records: (db.prepare("SELECT COUNT(*) AS count FROM source_import_records").get() as { count: number }).count,
			}));
			expect(rows).toEqual({
				jobs: [
					{ agent_id: "agent-a", state: "cancelled", generation: 4, lease_token: null },
					{ agent_id: "agent-b", state: "cancelled", generation: 4, lease_token: null },
				],
				files: 0,
				records: 0,
			});
			for (const agentId of agents) expect(existsSync(join(stagedDirectory, `${agentId}.jsonl`))).toBe(false);
		} finally {
			if (oldOwner === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_WORKER");
			else process.env.SIGNET_DB_OWNER_WORKER = oldOwner;
		}
	});
	it("retains the import ledger when purge cannot safely inspect staged data", async () => {
		const oldOwner = process.env.SIGNET_DB_OWNER_WORKER;
		process.env.SIGNET_DB_OWNER_WORKER = "1";
		const sourceId = "unsafe-transcript-source";
		const outside = mkdtempSync(join(tmpdir(), "signet-source-purge-unsafe-outside-"));
		const outsideFile = join(outside, sourceId, "source.jsonl");
		mkdirSync(join(outside, sourceId), { recursive: true });
		writeFileSync(outsideFile, "keep");
		mkdirSync(join(dir, "imports"), { recursive: true });
		symlinkSync(outside, join(dir, "imports", "transcripts"));
		try {
			await getDbAccessor().withWriteTxAsync((db) => {
				db.prepare(
					"INSERT INTO source_import_jobs (id, kind, agent_id, schema_id, adapter_version, state, generation, lease_token) VALUES ('unsafe-purge-job', 'import', 'agent-a', 'signet-export.v1', 1, 'queued', 3, 'unsafe-purge-lease')",
				).run();
				db.prepare(
					"INSERT INTO source_import_files (id, job_id, source_id, agent_id, ordinal, name, managed_path, state) VALUES ('unsafe-purge-file', 'unsafe-purge-job', ?, 'agent-a', 0, 'source.jsonl', ?, 'ready')",
				).run(sourceId, `imports/transcripts/${sourceId}/source.jsonl`);
				db.prepare(
					"INSERT INTO source_import_records (id, job_id, file_id, source_id, agent_id, ordinal, line_number, byte_offset, byte_length, raw_hash, status) VALUES ('unsafe-purge-record', 'unsafe-purge-job', 'unsafe-purge-file', ?, 'agent-a', 1, 1, 0, 4, 'staged-hash', 'pending')",
				).run(sourceId);
				seedLegacyTranscriptMigrations(db);
			});

			await expect(purgeSourceOwnedRows({ sourceId })).rejects.toThrow("symlink");
			const rows = await getDbAccessor().withReadDbAsync((db) => ({
				job: db
					.prepare("SELECT state, generation, lease_token FROM source_import_jobs WHERE id = 'unsafe-purge-job'")
					.get(),
				files: (db.prepare("SELECT COUNT(*) AS count FROM source_import_files").get() as { count: number }).count,
				records: (db.prepare("SELECT COUNT(*) AS count FROM source_import_records").get() as { count: number }).count,
			}));
			expect(rows).toEqual({
				job: { state: "cancelled", generation: 4, lease_token: null },
				files: 1,
				records: 1,
			});
			expect(readFileSync(outsideFile, "utf8")).toBe("keep");
		} finally {
			if (oldOwner === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_WORKER");
			else process.env.SIGNET_DB_OWNER_WORKER = oldOwner;
			rmSync(outside, { recursive: true, force: true });
		}
	});
	it("retains the import ledger when purge encounters a non-ENOENT filesystem failure", async () => {
		const oldOwner = process.env.SIGNET_DB_OWNER_WORKER;
		process.env.SIGNET_DB_OWNER_WORKER = "1";
		const sourceId = "permission-denied-transcript-source";
		const transcriptsDirectory = join(dir, "imports", "transcripts");
		const record = legacyExportRecord("agent-a");
		mkdirSync(join(transcriptsDirectory, sourceId), { recursive: true });
		writeFileSync(join(transcriptsDirectory, sourceId, "source.jsonl"), `${record.line}\n`);
		try {
			await getDbAccessor().withWriteTxAsync((db) => {
				db.prepare(
					"INSERT INTO source_import_jobs (id, kind, agent_id, schema_id, adapter_version, state) VALUES ('permission-purge-job', 'import', 'agent-a', 'signet-export.v1', 1, 'queued')",
				).run();
				db.prepare(
					"INSERT INTO source_import_files (id, job_id, source_id, agent_id, ordinal, name, managed_path, size_bytes, state) VALUES ('permission-purge-file', 'permission-purge-job', ?, 'agent-a', 0, 'source.jsonl', ?, ?, 'ready')",
				).run(sourceId, `imports/transcripts/${sourceId}/source.jsonl`, record.bytes + 1);
				db.prepare(
					"INSERT INTO source_import_records (id, job_id, file_id, source_id, agent_id, ordinal, line_number, byte_offset, byte_length, raw_hash, status) VALUES ('permission-purge-record', 'permission-purge-job', 'permission-purge-file', ?, 'agent-a', 1, 1, 0, ?, 'staged-hash', 'pending')",
				).run(sourceId, record.bytes);
				seedLegacyTranscriptMigrations(db);
			});
			chmodSync(transcriptsDirectory, 0o000);
			await expect(purgeSourceOwnedRows({ agentId: "agent-a", sourceId })).rejects.toMatchObject({ code: "EACCES" });
			const rows = await getDbAccessor().withReadDbAsync((db) => ({
				job: db
					.prepare("SELECT state, generation, lease_token FROM source_import_jobs WHERE id = 'permission-purge-job'")
					.get(),
				files: (db.prepare("SELECT COUNT(*) AS count FROM source_import_files").get() as { count: number }).count,
				records: (db.prepare("SELECT COUNT(*) AS count FROM source_import_records").get() as { count: number }).count,
			}));
			expect(rows).toEqual({
				job: { state: "queued", generation: 0, lease_token: null },
				files: 1,
				records: 1,
			});
		} finally {
			chmodSync(transcriptsDirectory, 0o700);
			if (oldOwner === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_WORKER");
			else process.env.SIGNET_DB_OWNER_WORKER = oldOwner;
		}
	});
	it("refreshes and purges graph rows by source artifact path", () => {
		const base = {
			agentId: "default",
			sourceId: "github:test",
			sourceKind: "source_github_issue",
			sourceRoot: "github://repos/Signet-AI/signetai",
			sourceParentPath: "github://Signet-AI/signetai",
			sourcePath: "github://Signet-AI/signetai/issues/12",
			displayName: "Index GitHub",
		};
		indexSourceArtifactStructure({
			...base,
			content: "# Index GitHub\n\nThis original source-backed issue claim should disappear after refresh.\n",
		});
		indexSourceArtifactStructure({
			...base,
			content: "# Index GitHub\n\nThis replacement source-backed issue claim should stay active after refresh.\n",
		});

		const attrs = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT content FROM entity_attributes WHERE agent_id = ? AND source_path = ?")
					.all("default", base.sourcePath) as Array<{ content: string }>,
		);
		expect(attrs).toEqual([]);

		const purged = purgeSourceArtifactStructure({
			agentId: "default",
			sourceId: base.sourceId,
			sourcePath: base.sourcePath,
		});
		expect(purged.entities).toBeGreaterThan(0);

		const counts = getDbAccessor().withReadDb((db) => ({
			entities: (
				db
					.prepare("SELECT COUNT(*) AS count FROM entities WHERE agent_id = ? AND source_path = ?")
					.get("default", base.sourcePath) as { count: number }
			).count,
			attrs: (
				db
					.prepare("SELECT COUNT(*) AS count FROM entity_attributes WHERE agent_id = ? AND source_path = ?")
					.get("default", base.sourcePath) as { count: number }
			).count,
			deps: (
				db
					.prepare("SELECT COUNT(*) AS count FROM entity_dependencies WHERE agent_id = ? AND source_path = ?")
					.get("default", base.sourcePath) as { count: number }
			).count,
		}));
		expect(counts).toEqual({ entities: 0, attrs: 0, deps: 0 });
	});

	it("purges source-owned aspects during whole-source removal", async () => {
		indexSourceArtifactStructure({
			agentId: "default",
			sourceId: "github:test",
			sourceKind: "source_github_doc",
			sourceRoot: "github://repos/Signet-AI/signetai",
			sourcePath: "github://Signet-AI/signetai/docs/README.md",
			displayName: "README",
			content: "# README\n\nThis source document is linked into the graph.\n",
		});
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 SELECT 'readme-aspect', id, 'default', 'overview', 'overview', 0.5, datetime('now'), datetime('now')
				 FROM entities WHERE source_path = 'github://Signet-AI/signetai/docs/README.md'`,
			).run();
		});

		const purged = await purgeSourceOwnedRows({ agentId: "default", sourceId: "github:test" });
		expect(purged).toBeGreaterThan(0);
		const counts = getDbAccessor().withReadDb((db) => ({
			entities: (
				db.prepare("SELECT COUNT(*) AS count FROM entities WHERE source_id = ?").get("github:test") as {
					count: number;
				}
			).count,
			aspects: (db.prepare("SELECT COUNT(*) AS count FROM entity_aspects").get() as { count: number }).count,
			attrs: (
				db.prepare("SELECT COUNT(*) AS count FROM entity_attributes WHERE source_id = ?").get("github:test") as {
					count: number;
				}
			).count,
		}));
		expect(counts).toEqual({ entities: 0, aspects: 0, attrs: 0 });
	});

	it("purges dreaming-derived claim values stamped with the source entry id", async () => {
		const db = getDbAccessor();
		db.withWriteTx((write) => {
			write
				.prepare(
					`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
					 VALUES ('derived-entity', 'Derived', 'derived', 'project', 'default', 0, datetime('now'), datetime('now'))`,
				)
				.run();
			txIngestEnvelope(write, {
				author: { userId: null, credential: "system" },
				id: "derived-claim",
				content: "dreaming-derived claim",
				normalizedContent: "dreaming-derived claim",
				contentHash: "semantic-attribute:derived-claim",
				who: "dreaming",
				why: "Derived semantic attribute",
				project: WriteProject.fromSource(null),
				importance: 0.5,
				type: "semantic",
				tags: "semantic,attribute",
				pinned: 0,
				extractionStatus: "completed",
				updatedBy: "dreaming",
				memoryKind: null,
				sourceType: "dreaming",
				sourceId: "obsidian:signet",
				sourcePath: "vault/derived.md",
				agentId: "default",
				visibility: "global",
				createdAt: new Date().toISOString(),
			});
			write
				.prepare(
					`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
					 VALUES ('derived-aspect', 'derived-entity', 'default', 'facts', 'facts', 0.5, datetime('now'), datetime('now'))`,
				)
				.run();
			write
				.prepare(
					`INSERT INTO entity_attributes
					 (id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance, status,
					  group_key, claim_key, version, created_at, updated_at, source_id, source_root)
					 VALUES ('derived-claim', 'derived-aspect', 'default', 'attribute', 'dreaming-derived claim', 'dreaming-derived claim',
					  0.8, 0.5, 'active', 'general', 'target', 1, datetime('now'), datetime('now'), 'obsidian:signet', 'dreaming')`,
				)
				.run();
			write.prepare("UPDATE entity_attributes SET memory_id = ? WHERE id = ?").run("derived-claim", "derived-claim");
			write
				.prepare(
					`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
					 VALUES ('other-entity', 'Other', 'other', 'project', 'default', 0, datetime('now'), datetime('now'))`,
				)
				.run();
			write
				.prepare(
					`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
					 VALUES ('other-aspect', 'other-entity', 'default', 'facts', 'facts', 0.5, datetime('now'), datetime('now'))`,
				)
				.run();
			write
				.prepare(
					`INSERT INTO entity_attributes
					 (id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance, status,
					  group_key, claim_key, version, created_at, updated_at, source_id)
					 VALUES ('other-claim', 'other-aspect', 'default', 'attribute', 'unrelated claim', 'unrelated claim',
					  0.8, 0.5, 'active', 'general', 'target', 1, datetime('now'), datetime('now'), 'other:source')`,
				)
				.run();
		});

		const purged = await purgeSourceOwnedRows({ agentId: "default", sourceId: "obsidian:signet" });
		expect(purged).toBeGreaterThan(0);
		const counts = getDbAccessor().withReadDb((read) => ({
			derived: (
				read.prepare("SELECT COUNT(*) AS count FROM entity_attributes WHERE id = ?").get("derived-claim") as {
					count: number;
				}
			).count,
			other: (
				read.prepare("SELECT COUNT(*) AS count FROM entity_attributes WHERE id = ?").get("other-claim") as {
					count: number;
				}
			).count,
			semanticMemory: (
				read.prepare("SELECT is_deleted FROM memories WHERE id = ?").get("derived-claim") as { is_deleted: number }
			).is_deleted,
		}));
		expect(counts).toEqual({ derived: 0, other: 1, semanticMemory: 1 });
	});

	it("keeps a claim whose quote is not plain text until its source drops it", () => {
		const path = "/vault/\ufdd0.md";
		const base = {
			agentId: "default",
			sourceId: "odd-source",
			sourceKind: "note",
			sourceRoot: "/vault",
			sourcePath: path,
		};
		const cited = { source_path: path };
		const evidence = {
			cut: [{ ...cited, quote: "The port \ud83d" }],
			spaced: [{ ...cited, quote: "\udea2  is\nopen" }],
			noncharacter: [{ ...cited, quote: "Mark \ufdd0n stays" }],
			tail: [{ ...cited, quote: "stays. \ud83d" }],
			reference: [{ source_ref: `artifact:${path}`, quote: "is open" }],
			session: [{ source_ref: "artifact:odd-\ufdd0", quote: "is open" }],
			absent: [{ ...cited, quote: "The port \ud83e" }],
		};
		getDbAccessor().withWriteTx((db) => {
			db.exec(
				`INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('odd','Odd','odd','project','default',datetime('now'),datetime('now'));
				INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name,created_at,updated_at) VALUES('odd','odd','default','state','state',datetime('now'),datetime('now'))`,
			);
			db.prepare(
				`INSERT INTO memory_artifacts(agent_id,source_id,source_path,source_sha256,source_kind,session_id,session_token,content,captured_at,updated_at)
				VALUES('default','odd-source',?,'x','note',?,'odd','x',datetime('now'),datetime('now'))`,
			).run(path, "odd-\ufdd0");
			for (const [id, items] of Object.entries(evidence))
				db.prepare(
					`INSERT INTO entity_attributes(id,aspect_id,agent_id,kind,content,normalized_content,status,claim_key,source_id,source_path,source_root,proposal_evidence,created_at,updated_at)
					VALUES(?,'odd','default','attribute',?,?,'active',?,'odd-source',?,'dreaming',?,datetime('now'),datetime('now'))`,
				).run(id, id, id, id, path, JSON.stringify(items));
		});
		const flagged = () =>
			getDbAccessor().withReadDb((db) =>
				db
					.prepare("SELECT subject_ref FROM dreaming_attention WHERE kind = 'contested_claim' ORDER BY subject_ref")
					.all()
					.map((row) => row.subject_ref),
			);

		indexSourceArtifactStructure({ ...base, content: "The port 🚢 is open. Mark \ufdd0n stays. \ud83d" });
		expect(flagged()).toEqual(["attribute:absent"]);
		indexSourceArtifactStructure({ ...base, content: "The port is shut." });
		expect(flagged()).toEqual(
			Object.keys(evidence)
				.map((id) => `attribute:${id}`)
				.sort(),
		);
	});

	it("stamps source-backed Dreaming writes with the purge key end to end", async () => {
		const quote = "Nightly drift detection protects the edge fleet.";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, source_id, source_node_id,
				  session_id, session_token, captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('default', 'sources/nightly.md', 'nightly-sha', 'source_obsidian_markdown',
				  'obsidian:nightly', 'note-node-1', 'source-session', 'source-token',
				  datetime('now'),
				  datetime('now'), ?, datetime('now'), 0)`,
			).run(quote);
		});

		const result = await runDreamingAgentPass(
			getDbAccessor(),
			{
				async run(input) {
					const apply = input.tools.find((tool) => tool.name === "apply_ontology_ops");
					if (!apply) throw new Error("Missing apply_ontology_ops");
					await apply.execute(
						"source-owned-call",
						{
							agentId: "default",
							operations: [
								{
									operation: "create_entity",
									payload: { name: "Nightly Drift Detection", type: "workflow" },
									reason: "The source names a durable operational workflow.",
									evidence: [
										{
											source_ref: "artifact:sources/nightly.md",
											source_kind: "source_obsidian_markdown",
											source_id: "note-node-1",
											source_path: "sources/nightly.md",
											quote,
										},
									],
								},
							],
						},
						undefined,
						undefined,
						{} as never,
					);
					return { summary: "Applied source-owned Dreaming entity" };
				},
			},
			DREAMING_CONFIG,
			dir,
			"default",
			["default"],
			"incremental",
		);

		expect(result).toMatchObject({ applied: 1, failed: 0 });
		const derived = getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT source_id, source_kind, source_path, source_root
					 FROM entities WHERE agent_id = 'default' AND name = 'Nightly Drift Detection'`,
				)
				.get(),
		);
		expect(derived).toEqual({
			source_id: "obsidian:nightly",
			source_kind: "source_obsidian_markdown",
			source_path: "sources/nightly.md",
			source_root: "dreaming",
		});

		await purgeSourceOwnedRows({ agentId: "default", sourceId: "obsidian:nightly" });
		expect(
			getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT COUNT(*) AS count FROM entities WHERE name = ?").get("Nightly Drift Detection") as {
						count: number;
					},
			).count,
		).toBe(0);
	});

	it.each(["metadata", "artifact", "memory"] as const)("preserves claims cited as %s on reindex", async (form) => {
		const base = {
			agentId: "default",
			sourceId: "github:test",
			sourceKind: "source_github_issue",
			sourceRoot: "github://repos/Signet-AI/signetai",
			sourcePath: "github://Signet-AI/signetai/issues/12",
			displayName: "Fleet issue",
		};
		const kept = "The edge fleet runs nightly drift detection.";
		const dropped = "Drift reports go to the ops channel.";
		const original = `# Fleet\n\n${kept}\n\n${dropped}\n`;
		const edited = `# Fleet\n\n${kept}\n\nDrift reports go to the on-call pager.\n`;
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, source_id, source_node_id,
				  session_id, session_token, captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('default', ?, 'fleet-sha', 'source_github_issue', 'github:test', 'issue-12',
				  'source-session', 'source-token', datetime('now'), datetime('now'), ?, datetime('now'), 0)`,
			).run(base.sourcePath, original);
			db.prepare(
				`INSERT INTO memories (id, content, source_type, memory_kind, visibility,
				 agent_id, source_id, source_path, created_at, updated_at)
				 VALUES ('fleet-capture', ?, 'source_github_issue', 'episodic', 'normal',
				 'default', 'github:test', ?, datetime('now'), datetime('now'))`,
			).run(original, base.sourcePath);
			db.prepare(
				`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES ('e-fleet', 'Edge Fleet', 'edge fleet', 'project', 'default', 1, datetime('now'), datetime('now'))`,
			).run();
			db.prepare(
				`INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('a-ops', 'e-fleet', 'default', 'operations', 'operations', 0.5, datetime('now'), datetime('now'))`,
			).run();
		});
		indexSourceArtifactStructure({ ...base, content: original });
		const references = {
			metadata: `artifact:${base.sourcePath}`,
			artifact: `artifact:${base.sourcePath}`,
			memory: "memory:fleet-capture",
		};
		const reference = references[form];
		const evidence = (quote: string) => [
			{
				source_ref: reference,
				...(form === "metadata"
					? {
							source_kind: "source_github_issue",
							source_id: "issue-12",
							source_path: base.sourcePath,
						}
					: {}),
				quote,
			},
		];
		const filed = await applyDreamingOperations({
			accessor: getDbAccessor(),
			agentId: "default",
			actor: "dreaming",
			operations: [
				{
					operation: "add_claim_value",
					payload: {
						entityId: "e-fleet",
						aspectId: "a-ops",
						claimKey: "drift_detection",
						value: "Runs nightly drift detection.",
					},
					evidence: evidence(kept),
				},
				{
					operation: "add_claim_value",
					payload: {
						entityId: "e-fleet",
						aspectId: "a-ops",
						claimKey: "drift_reports",
						value: "Drift reports go to the ops channel.",
					},
					evidence: evidence(dropped),
				},
			],
		});
		expect(filed.ok).toBe(true);
		const claims = () =>
			getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare("SELECT id, claim_key, status FROM entity_attributes WHERE aspect_id = 'a-ops' ORDER BY claim_key")
						.all() as Array<{ id: string; claim_key: string; status: string }>,
			);
		const flags = () =>
			getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare("SELECT id, subject_ref, resolved_at FROM dreaming_attention WHERE kind = 'contested_claim'")
						.all() as Array<{ id: string; subject_ref: string; resolved_at: string | null }>,
			);
		const [detection, reports] = claims();
		expect(detection?.claim_key).toBe("drift_detection");
		expect(reports?.claim_key).toBe("drift_reports");

		indexSourceArtifactStructure({ ...base, content: original });
		expect(flags()).toEqual([]);

		indexSourceArtifactStructure({ ...base, content: edited });
		expect(claims().map((claim) => claim.status)).toEqual(["active", "active"]);
		const pending = flags();
		expect(pending.map((flag) => flag.subject_ref)).toEqual([`attribute:${reports?.id}`]);

		const wrongTarget = await applyDreamingOperations({
			accessor: getDbAccessor(),
			agentId: "default",
			actor: "dreaming",
			operations: [
				{
					operation: "archive_claim_value",
					payload: { target: detection?.id, reason: "The issue no longer states this." },
					provenance: `attention:${pending[0]?.id}`,
				},
			],
		});
		expect(wrongTarget.ok).toBe(false);

		const archived = await applyDreamingOperations({
			accessor: getDbAccessor(),
			agentId: "default",
			actor: "dreaming",
			operations: [
				{
					operation: "archive_claim_value",
					payload: { target: reports?.id, reason: "The issue now routes drift reports to the pager." },
					provenance: `attention:${pending[0]?.id}`,
				},
			],
		});
		expect(archived.ok).toBe(true);
		expect(claims().map((claim) => claim.status)).toEqual(["active", "deleted"]);
		expect(flags()[0]?.resolved_at).not.toBeNull();

		purgeSourceArtifactStructure({ agentId: "default", sourceId: base.sourceId, sourcePath: base.sourcePath });
		expect(claims().map((claim) => claim.status)).toEqual(["active", "deleted"]);
		const removed = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						"SELECT json_extract(details_json, '$.reason') AS reason FROM dreaming_attention WHERE subject_ref = ? AND resolved_at IS NULL",
					)
					.get(`attribute:${detection?.id}`) as { reason: string } | null,
		);
		expect(removed?.reason).toBe("source_removed");
	});
});
