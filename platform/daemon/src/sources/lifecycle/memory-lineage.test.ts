import { initTestDbAccessor } from "../../runtime/testing/db-owner-fixture";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { get_encoding } from "tiktoken/init";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";

async function closeTestDatabase(): Promise<void> {
	await (await import("../../db/owner/runtime")).closeDbOwner();
	Bun.gc(true);
	await closeDbAccessor();
}

import {
	recordEmbeddingProviderFailure,
	resetEmbeddingCircuitBreakers,
} from "../../inference/embeddings/circuit-breaker";
import {
	ensureCanonicalManifest,
	indexCanonicalTranscriptJsonl,
	indexExternalMemoryArtifact,
	MEMORY_PROJECTION_MAX_TOKENS,
	purgeCanonicalNoiseSessions,
	purgeCanonicalNoiseSessionsOnce,
	reindexMemoryArtifacts,
	renderMemoryProjection,
	resetProjectionPurgeState,
	updateManifest,
	writeCompactionArtifact,
	writeSummaryArtifact,
} from "./memory-lineage";
import { writeSessionTranscriptRow } from "../../transcripts/store/session-transcripts";
import { NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID } from "../providers/native-memory/constants";
import { cleanupTestTempDir, createTestTempDir } from "../../runtime/testing/test-temp-dir";
import { canonicalTranscriptPath } from "../../transcripts/store/jsonl";

const tok = get_encoding("cl100k_base");

let dir = "";
let prev: string | undefined;

async function resetWorkspace(): Promise<void> {
	await closeTestDatabase();
	resetProjectionPurgeState();
	rmSync(join(dir, "memory"), { recursive: true, force: true });
	mkdirSync(join(dir, "memory"), { recursive: true });
	await initTestDbAccessor(join(dir, "memory", "memories.db"));
}

async function addSummary(input: {
	readonly sessionId: string;
	readonly project: string;
	readonly minutesAgo: number;
}): Promise<void> {
	const stamp = new Date(Date.now() - input.minutesAgo * 60_000).toISOString();
	await writeSummaryArtifact({
		agentId: "default",
		sessionId: input.sessionId,
		sessionKey: input.sessionId,
		project: input.project,
		harness: "codex",
		capturedAt: stamp,
		startedAt: stamp,
		endedAt: stamp,
		summary: `Resolved projection pressure for ${input.sessionId} in platform/daemon/src/sources/lifecycle/memory-lineage.ts and verified deterministic ledger rendering stayed readable under load.`,
	});
}

describe("memory-lineage", () => {
	it("canonical async artifact indexing inherits the stored scoped speaker and session label", async () => {
		const sessionKey = "speaker-session";
		const transcript = "User: classified speaker evidence";
		getDbAccessor().withWriteTx((db) => {
			db.exec(
				"INSERT INTO classifications(id,name) VALUES('cls_session','Session'); INSERT INTO classification_assignments VALUES('session','speaker-session','default','cls_session','carol','now')",
			);
			for (const [agentId, userId] of [
				["default", "alice"],
				["other", "bob"],
			]) {
				if (!agentId || !userId) throw new Error("missing speaker fixture");
				expect(
					writeSessionTranscriptRow(db, {
						agentId,
						sessionKey,
						transcript,
						harness: "codex",
						project: null,
						author: { userId, credential: `session:${userId}` },
					}),
				).toBe("written");
			}
		});
		await indexCanonicalTranscriptJsonl({
			agentId: "default",
			sessionId: sessionKey,
			sessionKey,
			transcript,
			harness: "codex",
			project: null,
			capturedAt: new Date().toISOString(),
			startedAt: null,
			endedAt: null,
		});
		const rows = await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare(
					"SELECT author_user_id,compartment_id FROM memory_artifacts WHERE agent_id='default' AND session_key=?",
				)
				.all(sessionKey),
		);
		expect(rows).toEqual([{ author_user_id: "alice", compartment_id: expect.any(Number) }]);
	});

	it("R2 newly created compaction manifests and fragments keep the caller author", async () => {
		const now = new Date().toISOString();
		await writeCompactionArtifact({
			author: { userId: "usr_artifact_owner", credential: "session:fixture" },
			agentId: "default",
			sessionId: "authored-compaction",
			sessionKey: "authored-compaction",
			project: null,
			harness: "hermes-agent",
			capturedAt: now,
			startedAt: now,
			endedAt: now,
			summary: "Built a deterministic parser and verified the principal at its native write boundary.",
		});
		const rows = await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare(
					"SELECT source_kind,author_user_id FROM memory_artifacts WHERE session_key='authored-compaction' ORDER BY source_kind",
				)
				.all(),
		);
		expect(rows).toEqual([
			{ source_kind: "compaction", author_user_id: "usr_artifact_owner" },
			{ source_kind: "manifest", author_user_id: "usr_artifact_owner" },
		]);
	});

	beforeAll(async () => {
		prev = process.env.SIGNET_PATH;
		dir = createTestTempDir("signet-memory-lineage-");
		process.env.SIGNET_PATH = dir;
		writeFileSync(
			join(dir, "agent.yaml"),
			`memory:
  pipelineV2:
    enabled: false
`,
		);
		await resetWorkspace();
	});

	beforeEach(async () => {
		await resetWorkspace();
		resetEmbeddingCircuitBreakers();
	});

	afterAll(async () => {
		await closeTestDatabase();
		cleanupTestTempDir(dir);
		if (prev === undefined) {
			Reflect.deleteProperty(process.env, "SIGNET_PATH");
			return;
		}
		if (prev === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = prev;
	});

	it("filters /tmp artifact sessions from the ledger and clips older rows within budget", async () => {
		for (let i = 0; i < 220; i++) {
			await addSummary({
				sessionId: `real-${i}`,
				project: "/home/nicholai/signet/signetai",
				minutesAgo: i,
			});
		}
		for (let i = 0; i < 40; i++) {
			await addSummary({
				sessionId: `tmp-${i}`,
				project: "/tmp/signetai",
				minutesAgo: i + 500,
			});
		}

		const renderStartedAt = performance.now();
		const rendered = (await renderMemoryProjection("default")).content;
		const renderDurationMs = performance.now() - renderStartedAt;

		expect(rendered).toContain("## Session Ledger (Last 30 Days)");
		expect(rendered).toContain("older ledger rows clipped:");
		expect(rendered).not.toContain("/tmp/signetai");
		expect(tok.encode(rendered).length).toBeLessThanOrEqual(MEMORY_PROJECTION_MAX_TOKENS);
		expect(renderDurationMs).toBeLessThan(4_000);
	}, 15_000);

	it("routes active artifact indexing and deletion writes through the owner", () => {
		const source = readFileSync(new URL("./memory-lineage.ts", import.meta.url), "utf8");
		const indexing = source.slice(
			source.indexOf("export async function indexExternalMemoryArtifact"),
			source.indexOf("export async function indexCanonicalTranscriptJsonl"),
		);
		const deletion = source.slice(
			source.indexOf("export async function softDeleteArtifactRowsForPath"),
			source.indexOf("const reindexFlights", source.indexOf("export async function softDeleteArtifactRowsForPath")),
		);
		expect(source).toContain("dbOwnerSourceArtifactUpsert");
		expect(indexing).not.toContain("runWriteTxAsync");
		expect(deletion).toContain("dbOwnerBatch");
		expect(deletion).not.toContain("getDbAccessor");
		expect(source).toContain("dbOwnerSourceArtifactUpsertBatch");
		expect(source).toContain('operation: "sources.reindex.artifacts-delete"');
	});

	it("runs projection purge at most once per workspace state", async () => {
		await addSummary({
			sessionId: "drop-once",
			project: "/tmp/signetai",
			minutesAgo: 1,
		});

		expect(await purgeCanonicalNoiseSessionsOnce("default", "test cleanup")).toBe(1);
		expect(await purgeCanonicalNoiseSessionsOnce("default", "test cleanup")).toBe(0);
	});

	it("tombstones existing temp-session artifacts without touching real sessions", async () => {
		await addSummary({
			sessionId: "keep-me",
			project: "/home/nicholai/signet/signetai",
			minutesAgo: 1,
		});
		await addSummary({
			sessionId: "drop-me",
			project: "/tmp/signetai",
			minutesAgo: 2,
		});

		const removed = await purgeCanonicalNoiseSessions("default", "test cleanup");

		expect(removed).toBe(1);

		const rows = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						`SELECT project, session_token
						 FROM memory_artifacts
						 WHERE source_kind = 'summary'
						 ORDER BY project ASC`,
					)
					.all() as Array<{ project: string | null; session_token: string }>,
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.project).toBe("/home/nicholai/signet/signetai");

		const tombstones = getDbAccessor().withReadDb(
			(db) => db.prepare("SELECT reason FROM memory_artifact_tombstones").all() as Array<{ reason: string }>,
		);
		expect(tombstones).toEqual([{ reason: "test cleanup" }]);
	});

	it("removes canonical noise artifact files after tombstoning them", async () => {
		await addSummary({
			sessionId: "drop-file",
			project: "/tmp/signetai",
			minutesAgo: 1,
		});

		const row = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						`SELECT source_path
						 FROM memory_artifacts
						 WHERE session_id = ? AND source_kind = 'summary'`,
					)
					.get("drop-file") as { source_path: string },
		);
		expect(existsSync(join(dir, row.source_path))).toBe(true);

		expect(await purgeCanonicalNoiseSessions("default", "test cleanup")).toBe(1);
		expect(existsSync(join(dir, row.source_path))).toBe(false);
	});

	it("manifest lock contention yields to the event loop and removes dead owners", async () => {
		const stamp = new Date().toISOString();
		const manifest = await ensureCanonicalManifest({
			agentId: "default",
			sessionId: "manifest-lock-contention",
			sessionKey: "manifest-lock-contention",
			project: "/home/user/project",
			harness: "codex",
			capturedAt: stamp,
			startedAt: stamp,
			endedAt: stamp,
		});
		const lockPath = `${manifest.path}.lock`;

		mkdirSync(lockPath);
		writeFileSync(`${lockPath}/owner.json`, JSON.stringify({ pid: process.pid, token: "live-test-owner" }));
		const startedAt = performance.now();
		const timer = new Promise<number>((resolve) => setTimeout(() => resolve(performance.now() - startedAt), 10));
		const update = updateManifest(manifest.path, (frontmatter) => ({
			...frontmatter,
			summary_status: "completed",
		}));

		const eventLoopLag = await timer;
		expect(eventLoopLag).toBeLessThan(100);
		rmSync(lockPath, { recursive: true, force: true });
		const updated = await update;
		expect(updated.frontmatter.summary_status).toBe("completed");

		mkdirSync(lockPath);
		writeFileSync(`${lockPath}/owner.json`, JSON.stringify({ pid: process.pid + 100_000, token: "dead-test-owner" }));
		const recovered = await updateManifest(manifest.path, (frontmatter) => ({
			...frontmatter,
			transcript_status: "completed",
		}));
		expect(recovered.frontmatter.transcript_status).toBe("completed");
		expect(existsSync(lockPath)).toBe(false);
	});

	it("concurrent manifest updates are serialized without losing revisions", async () => {
		const stamp = new Date().toISOString();
		const manifest = await ensureCanonicalManifest({
			agentId: "default",
			sessionId: "manifest-lock-queue",
			sessionKey: "manifest-lock-queue",
			project: "/home/user/project",
			harness: "codex",
			capturedAt: stamp,
			startedAt: stamp,
			endedAt: stamp,
		});

		const updates = Array.from({ length: 12 }, (_, index) =>
			updateManifest(manifest.path, (frontmatter) => ({
				...frontmatter,
				last_writer: index,
			})),
		);
		const results = await Promise.all(updates);
		const revisions = results.map((result) => result.revision).sort((a, b) => a - b);

		expect(revisions).toEqual(Array.from({ length: 12 }, (_, index) => index + 2));
		expect(results[results.length - 1]?.frontmatter.last_writer).toBe(11);
	});

	it("writeSummaryArtifact is idempotent for identical content and rejects content mutation", async () => {
		const stamp = new Date().toISOString();
		const base = {
			agentId: "default",
			sessionId: "idem-test",
			sessionKey: "idem-test",
			project: "/home/user/project",
			harness: "codex",
			capturedAt: stamp,
			startedAt: stamp,
			endedAt: stamp,
		};

		const first = await writeSummaryArtifact({
			...base,
			summary: "First summary content for the session.",
		});
		expect(first.summaryPath).toBeTruthy();

		const second = await writeSummaryArtifact({
			...base,
			summary: "First summary content for the session.",
		});
		expect(second.summaryPath).toBe(first.summaryPath);

		await expect(
			writeSummaryArtifact({
				...base,
				summary: "Completely different content from a retry.",
			}),
		).rejects.toThrow("Refusing to mutate immutable artifact");

		const rows = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(`SELECT COUNT(*) AS count FROM memory_artifacts WHERE session_id = ? AND source_kind = 'summary'`)
					.get("idem-test") as { count: number },
		);
		expect(rows.count).toBe(1);
	});

	it("keeps canonical sessions when any artifact row carries a real project", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id,
					session_key, session_token, project, harness, captured_at,
					started_at, ended_at, manifest_path, source_node_id,
					memory_sentence, memory_sentence_quality, content, updated_at
				) VALUES (?, ?, ?, 'summary', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'ok', ?, ?)`,
			).run(
				"default",
				"memory/mixed-one.md",
				"sha-mixed-one",
				"tmp-mixed",
				null,
				"tok-mixed",
				null,
				"test",
				now,
				null,
				null,
				null,
				"noise sentence",
				"noise content",
				now,
			);
			db.prepare(
				`INSERT INTO memory_artifacts (
					agent_id, source_path, source_sha256, source_kind, session_id,
					session_key, session_token, project, harness, captured_at,
					started_at, ended_at, manifest_path, source_node_id,
					memory_sentence, memory_sentence_quality, content, updated_at
				) VALUES (?, ?, ?, 'transcript', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'ok', ?, ?)`,
			).run(
				"default",
				"memory/mixed-two.md",
				"sha-mixed-two",
				"real-mixed",
				"real-mixed",
				"tok-mixed",
				"/home/nicholai/signet/signetai",
				"codex",
				now,
				null,
				null,
				null,
				"real sentence",
				"real content",
				now,
			);
		});

		expect(await purgeCanonicalNoiseSessions("default", "test cleanup")).toBe(0);

		const count = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE session_token = ?").get("tok-mixed") as {
					count: number;
				},
		);
		expect(count.count).toBe(2);
	});

	describe("reindexMemoryArtifacts incremental", () => {
		it("halts a small scan before accumulating or flushing when the shared provider circuit is already open", async () => {
			await addSummary({ sessionId: "seed-open", project: "/home/nicholai/signet/signetai", minutesAgo: 1 });
			getDbAccessor().withWriteTx((db) => {
				db.prepare("DELETE FROM memory_artifacts WHERE agent_id = ?").run("default");
			});
			recordEmbeddingProviderFailure("native:nomic-embed-text-v1.5:", 10_000);

			await reindexMemoryArtifacts("default");

			const count = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ?").get("default") as {
						count: number;
					},
			);
			expect(count.count).toBe(0);
		});

		it("first boot: empty cache + empty DB → full scan", async () => {
			await addSummary({ sessionId: "scan-a", project: "/home/nicholai/signet/signetai", minutesAgo: 1 });
			await addSummary({ sessionId: "scan-b", project: "/home/nicholai/signet/signetai", minutesAgo: 2 });

			getDbAccessor().withWriteTx((db) => {
				db.prepare("DELETE FROM memory_artifacts WHERE agent_id = ?").run("default");
			});

			await reindexMemoryArtifacts("default");

			const count = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ?").get("default") as {
						count: number;
					},
			);
			expect(count.count).toBe(4);
		});

		it("second call with no mtime change → no-op", async () => {
			await addSummary({ sessionId: "no-op", project: "/home/nicholai/signet/signetai", minutesAgo: 1 });

			await reindexMemoryArtifacts("default");

			const before = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							`SELECT source_path, updated_at
							 FROM memory_artifacts
							 WHERE agent_id = ?
							 ORDER BY source_path ASC`,
						)
						.all("default") as Array<{ source_path: string; updated_at: string }>,
			);

			await Bun.sleep(5);
			await reindexMemoryArtifacts("default");

			const after = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							`SELECT source_path, updated_at
							 FROM memory_artifacts
							 WHERE agent_id = ?
							 ORDER BY source_path ASC`,
						)
						.all("default") as Array<{ source_path: string; updated_at: string }>,
			);

			expect(after).toEqual(before);
		});

		it("does not trust editable source_path frontmatter during canonical reindex", async () => {
			await addSummary({ sessionId: "spoof-source", project: "/home/nicholai/signet/signetai", minutesAgo: 1 });
			const row = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							`SELECT source_path
							 FROM memory_artifacts
							 WHERE agent_id = ? AND session_id = ? AND source_kind = 'summary'`,
						)
						.get("default", "spoof-source") as { source_path: string },
			);
			const artifactPath = join(dir, row.source_path);
			writeFileSync(
				artifactPath,
				readFileSync(artifactPath, "utf8").replace(
					"\n---\n",
					`\nsource_path: memory/spoofed-summary.md\nsource_node_id: ${NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID}\n---\n`,
				),
			);
			getDbAccessor().withWriteTx((db) => {
				db.prepare("DELETE FROM memory_artifacts WHERE agent_id = ?").run("default");
			});

			await reindexMemoryArtifacts("default");

			const rows = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							`SELECT source_path, source_node_id
							 FROM memory_artifacts
							 WHERE agent_id = ?
							 ORDER BY source_path ASC`,
						)
						.all("default") as Array<{ source_path: string; source_node_id: string | null }>,
			);
			expect(rows.some((candidate) => candidate.source_path === "memory/spoofed-summary.md")).toBe(false);
			expect(
				rows.some((candidate) => candidate.source_path === row.source_path && candidate.source_node_id === null),
			).toBe(true);
		});

		it("new file added → picked up on next call", async () => {
			await addSummary({ sessionId: "new-file-a", project: "/home/nicholai/signet/signetai", minutesAgo: 1 });
			await reindexMemoryArtifacts("default");

			const baseline = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ?").get("default") as {
						count: number;
					},
			);

			await addSummary({ sessionId: "new-file-b", project: "/home/nicholai/signet/signetai", minutesAgo: 2 });
			getDbAccessor().withWriteTx((db) => {
				db.prepare("DELETE FROM memory_artifacts WHERE session_id = ?").run("new-file-b");
			});

			await reindexMemoryArtifacts("default");

			const after = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ?").get("default") as {
						count: number;
					},
			);

			expect(after.count).toBe(baseline.count + 2);
		});

		it("scoped reindex keeps another agent's row at a shared source_path", async () => {
			const stamp = new Date(Date.now() - 60_000).toISOString();
			const written = await writeSummaryArtifact({
				agentId: "other-agent",
				sessionId: "other-agent-session",
				sessionKey: "other-agent-session",
				project: "/home/nicholai/signet/signetai",
				harness: "codex",
				capturedAt: stamp,
				startedAt: stamp,
				endedAt: stamp,
				summary:
					"Resolved projection pressure for other-agent-session in platform/daemon/src/sources/lifecycle/memory-lineage.ts and verified scoped reindex deletes stayed isolated.",
			});
			await getDbAccessor().withWriteTxAsync((db) =>
				db
					.prepare(
						`INSERT INTO memory_artifacts
						 (agent_id, source_path, source_sha256, source_kind, session_id, session_key,
						  session_token, captured_at, content, updated_at)
						 SELECT ?, source_path, source_sha256, source_kind, session_id, session_key,
						        session_token, captured_at, content, updated_at
						 FROM memory_artifacts WHERE agent_id = ? AND source_path = ?`,
					)
					.run("default", "other-agent", written.summaryPath),
			);
			const sharedRows = () =>
				getDbAccessor().withReadDbAsync(
					async (db) =>
						db
							.prepare("SELECT agent_id FROM memory_artifacts WHERE source_path = ? ORDER BY agent_id")
							.all(written.summaryPath) as Array<{ agent_id: string }>,
				);
			expect((await sharedRows()).map((row) => row.agent_id)).toEqual(["default", "other-agent"]);

			const before = await getDbAccessor().withReadDbAsync(
				async (db) =>
					db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ?").get("other-agent") as {
						count: number;
					},
			);
			expect(before.count).toBeGreaterThan(0);

			await reindexMemoryArtifacts("default");

			const after = await getDbAccessor().withReadDbAsync(
				async (db) =>
					db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ?").get("other-agent") as {
						count: number;
					},
			);
			expect(after.count).toBe(before.count);
			expect((await sharedRows()).map((row) => row.agent_id)).toEqual(["other-agent"]);
		});

		it("deleted file → removed from DB", async () => {
			await addSummary({ sessionId: "delete-a", project: "/home/nicholai/signet/signetai", minutesAgo: 1 });
			await addSummary({ sessionId: "delete-b", project: "/home/nicholai/signet/signetai", minutesAgo: 2 });
			await reindexMemoryArtifacts("default");

			const target = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							`SELECT source_path
							 FROM memory_artifacts
							 WHERE agent_id = ?
							   AND source_kind = 'manifest'
							   AND session_id = ?`,
						)
						.get("default", "delete-b") as { source_path: string },
			);

			rmSync(join(dir, target.source_path), { force: true });
			await reindexMemoryArtifacts("default");

			const row = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT source_path FROM memory_artifacts WHERE source_path = ?").get(target.source_path) as {
						source_path: string;
					} | null,
			);

			expect(row).toBeNull();
		});

		it("cold cache re-reads artifacts when persisted mtime is missing and updated_at is stale", async () => {
			const agentId = "cache-cold";
			const oldStamp = "2000-01-01T00:00:00.000Z";
			await writeSummaryArtifact({
				agentId,
				sessionId: "cold-cache-session",
				sessionKey: "cold-cache-session",
				project: "/home/nicholai/signet/signetai",
				harness: "codex",
				capturedAt: new Date().toISOString(),
				startedAt: null,
				endedAt: null,
				summary: "Cold cache should trigger incremental refresh when DB already has stale rows.",
			});

			getDbAccessor().withWriteTx((db) => {
				db.prepare("UPDATE memory_artifacts SET source_mtime_ms = NULL, updated_at = ? WHERE agent_id = ?").run(
					oldStamp,
					agentId,
				);
			});

			resetProjectionPurgeState();
			await reindexMemoryArtifacts(agentId);

			const rows = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT updated_at FROM memory_artifacts WHERE agent_id = ?").all(agentId) as Array<{
						updated_at: string;
					}>,
			);

			expect(rows.length).toBeGreaterThan(0);
			expect(rows.every((row) => row.updated_at !== oldStamp)).toBe(true);
		});

		it("cold cache revalidates artifacts instead of trusting persisted source_mtime_ms", async () => {
			await addSummary({ sessionId: "mtime-seeded-skip", project: "/home/nicholai/signet/signetai", minutesAgo: 1 });
			await reindexMemoryArtifacts("default");

			const oldStamp = "2000-01-01T00:00:00.000Z";
			getDbAccessor().withWriteTx((db) => {
				db.prepare("UPDATE memory_artifacts SET updated_at = ? WHERE agent_id = ?").run(oldStamp, "default");
			});

			resetProjectionPurgeState();
			await reindexMemoryArtifacts("default");

			const rows = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT updated_at FROM memory_artifacts WHERE agent_id = ?").all("default") as Array<{
						updated_at: string;
					}>,
			);

			expect(rows.length).toBeGreaterThan(0);
			expect(rows.every((row) => row.updated_at !== oldStamp)).toBe(true);
		});

		it("cold cache refreshes upgraded rows missing source_mtime_ms", async () => {
			await addSummary({
				sessionId: "mtime-updated-at-fallback",
				project: "/home/nicholai/signet/signetai",
				minutesAgo: 1,
			});
			await reindexMemoryArtifacts("default");

			const rows = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare("SELECT source_path FROM memory_artifacts WHERE agent_id = ? ORDER BY source_path ASC")
						.all("default") as Array<{ source_path: string }>,
			);
			expect(rows.length).toBeGreaterThan(0);

			getDbAccessor().withWriteTx((db) => {
				for (const row of rows) {
					const nextUpdatedAt = new Date(statSync(join(dir, row.source_path)).mtimeMs).toISOString();
					db.prepare(
						"UPDATE memory_artifacts SET source_mtime_ms = NULL, updated_at = ? WHERE agent_id = ? AND source_path = ?",
					).run(nextUpdatedAt, "default", row.source_path);
				}
			});

			resetProjectionPurgeState();
			await reindexMemoryArtifacts("default");

			const after = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							"SELECT source_path, source_mtime_ms FROM memory_artifacts WHERE agent_id = ? ORDER BY source_path ASC",
						)
						.all("default") as Array<{ source_path: string; source_mtime_ms: number | null }>,
			);

			expect(after.length).toBe(rows.length);
			expect(after.every((row) => row.source_mtime_ms === statSync(join(dir, row.source_path)).mtimeMs)).toBe(true);
		});

		it("cold cache still refreshes persisted mtime for files changed while the daemon was down", async () => {
			await addSummary({
				sessionId: "mtime-changed-reprocess",
				project: "/home/nicholai/signet/signetai",
				minutesAgo: 1,
			});
			await reindexMemoryArtifacts("default");

			const target = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							`SELECT source_path, source_mtime_ms
							 FROM memory_artifacts
							 WHERE agent_id = ?
							   AND source_kind = 'summary'
							 ORDER BY source_path ASC
							 LIMIT 1`,
						)
						.get("default") as { source_path: string; source_mtime_ms: number | null },
			);
			expect(target.source_path).toBeDefined();
			expect(target.source_mtime_ms).not.toBeNull();

			const fullPath = join(dir, target.source_path);
			await Bun.sleep(20);
			const bumped = new Date(Date.now() + 2_000);
			utimesSync(fullPath, bumped, bumped);

			resetProjectionPurgeState();
			await reindexMemoryArtifacts("default");

			const after = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare("SELECT source_mtime_ms FROM memory_artifacts WHERE agent_id = ? AND source_path = ?")
						.get("default", target.source_path) as { source_mtime_ms: number | null } | null,
			);
			expect(after).not.toBeNull();
			expect(after?.source_mtime_ms).toBeGreaterThan(target.source_mtime_ms ?? 0);
		});

		it("cold cache does not trust sub-second source_mtime_ms drift", async () => {
			await addSummary({
				sessionId: "mtime-subsecond-reprocess",
				project: "/home/nicholai/signet/signetai",
				minutesAgo: 1,
			});
			await reindexMemoryArtifacts("default");

			const target = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							`SELECT source_path, source_mtime_ms
							 FROM memory_artifacts
							 WHERE agent_id = ?
							   AND source_kind = 'summary'
							 ORDER BY source_path ASC
							 LIMIT 1`,
						)
						.get("default") as { source_path: string; source_mtime_ms: number | null },
			);
			expect(target.source_mtime_ms).not.toBeNull();

			const bumpedMs = (target.source_mtime_ms ?? 0) + 500;
			const bumped = new Date(bumpedMs);
			utimesSync(join(dir, target.source_path), bumped, bumped);

			resetProjectionPurgeState();
			await reindexMemoryArtifacts("default");

			const after = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare("SELECT source_mtime_ms FROM memory_artifacts WHERE agent_id = ? AND source_path = ?")
						.get("default", target.source_path) as { source_mtime_ms: number | null } | null,
			);
			expect(after).not.toBeNull();
			expect(after?.source_mtime_ms).not.toBe(target.source_mtime_ms);
		});

		it("cold cache still indexes new files when DB rows already exist", async () => {
			await addSummary({
				sessionId: "mtime-existing-db",
				project: "/home/nicholai/signet/signetai",
				minutesAgo: 2,
			});
			await reindexMemoryArtifacts("default");

			const baseline = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ?").get("default") as {
						count: number;
					},
			);

			await addSummary({
				sessionId: "mtime-new-cold-cache",
				project: "/home/nicholai/signet/signetai",
				minutesAgo: 1,
			});
			getDbAccessor().withWriteTx((db) => {
				db.prepare("DELETE FROM memory_artifacts WHERE agent_id = ? AND session_id = ?").run(
					"default",
					"mtime-new-cold-cache",
				);
			});

			resetProjectionPurgeState();
			await reindexMemoryArtifacts("default");

			const after = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT COUNT(*) AS count FROM memory_artifacts WHERE agent_id = ?").get("default") as {
						count: number;
					},
			);

			expect(after.count).toBe(baseline.count + 2);
		});

		it("renderMemoryProjection output is identical on cold vs warm call", async () => {
			await addSummary({ sessionId: "parity-a", project: "/home/nicholai/signet/signetai", minutesAgo: 1 });
			await addSummary({ sessionId: "parity-b", project: "/home/nicholai/signet/signetai", minutesAgo: 2 });
			const cold = await renderMemoryProjection("default");
			const warm = await renderMemoryProjection("default");

			expect(warm.content).toBe(cold.content);
			expect(warm.fileCount).toBe(cold.fileCount);
		});

		it("cold-start cache reconciles DB rows for files deleted while daemon was down", async () => {
			await addSummary({ sessionId: "ghost-a", project: "/home/nicholai/signet/signetai", minutesAgo: 1 });
			await addSummary({ sessionId: "ghost-b", project: "/home/nicholai/signet/signetai", minutesAgo: 2 });
			await reindexMemoryArtifacts("default");

			const target = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare(
							`SELECT source_path
						 FROM memory_artifacts
						 WHERE agent_id = ? AND source_kind = 'manifest' AND session_id = ?`,
						)
						.get("default", "ghost-b") as { source_path: string },
			);

			rmSync(join(dir, target.source_path), { force: true });
			resetProjectionPurgeState();

			await reindexMemoryArtifacts("default");

			const row = getDbAccessor().withReadDb(
				(db) =>
					db.prepare("SELECT source_path FROM memory_artifacts WHERE source_path = ?").get(target.source_path) as {
						source_path: string;
					} | null,
			);
			expect(row).toBeNull();
		});

		it("projection is read-only and links the session's own manifest", async () => {
			const stamp = new Date().toISOString();
			const session = {
				agentId: "default",
				sessionId: "readonly-session",
				sessionKey: "readonly-session",
				project: "/home/nicholai/signet/signetai",
				harness: "codex",
				capturedAt: stamp,
				startedAt: null,
				endedAt: stamp,
			};
			await writeSummaryArtifact({ ...session, summary: "Kept the ledger projection read-only in memory-lineage.ts." });
			const jsonl = canonicalTranscriptPath(undefined, "codex");
			mkdirSync(dirname(jsonl), { recursive: true });
			writeFileSync(jsonl, `${JSON.stringify({ schema: "signet.transcript.v1", session_key: "readonly-session" })}\n`);
			await indexCanonicalTranscriptJsonl({ ...session, transcript: "User: keep the transcript\nAssistant: kept" });
			const rows = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare("SELECT source_kind, source_path, manifest_path FROM memory_artifacts WHERE session_id = ?")
						.all("readonly-session") as Array<{
						source_kind: string;
						source_path: string;
						manifest_path: string | null;
					}>,
			);
			expect(rows.find((row) => row.source_kind === "transcript")?.manifest_path).toBeNull();
			const manifest = join(dir, rows.find((row) => row.source_kind === "manifest")?.source_path ?? "");
			const victim = join(dirname(dir), `${dir.split("/").pop()}-outside.txt`);
			writeFileSync(victim, "outside the workspace\n");
			const files = [jsonl, manifest, victim];
			const before = files.map((file) => readFileSync(file, "utf8"));
			const entries = (): string[] => [dirname(jsonl), join(dir, "memory")].flatMap((path) => readdirSync(path)).sort();
			const listing = entries();
			try {
				for (const stored of [jsonl.slice(dir.length + 1), manifest, `../${victim.split("/").pop()}`, null]) {
					getDbAccessor().withWriteTx((db) => {
						db.prepare("UPDATE memory_artifacts SET manifest_path = ? WHERE session_id = ?").run(
							stored,
							"readonly-session",
						);
					});
					const { content } = await renderMemoryProjection("default");
					expect(files.map((file) => readFileSync(file, "utf8"))).toEqual(before);
					expect(content).toContain(`[[${relative(dir, manifest)}|manifest]]`);
				}
				expect(entries()).toEqual(listing);
			} finally {
				rmSync(victim, { force: true });
			}
		});
	});

	it("isolates ledger projections across agents", async () => {
		const stamp = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();

		await writeSummaryArtifact({
			agentId: "alice",
			sessionId: "alice-s1",
			sessionKey: "alice-s1",
			project: "/proj/alice",
			harness: "codex",
			capturedAt: stamp(3),
			startedAt: stamp(3),
			endedAt: stamp(3),
			summary: "Alice session one work.",
		});
		await writeSummaryArtifact({
			agentId: "alice",
			sessionId: "alice-s2",
			sessionKey: "alice-s2",
			project: "/proj/alice",
			harness: "codex",
			capturedAt: stamp(2),
			startedAt: stamp(2),
			endedAt: stamp(2),
			summary: "Alice session two work.",
		});
		await writeSummaryArtifact({
			agentId: "bob",
			sessionId: "bob-s1",
			sessionKey: "bob-s1",
			project: "/proj/bob",
			harness: "codex",
			capturedAt: stamp(1),
			startedAt: stamp(1),
			endedAt: stamp(1),
			summary: "Bob session one work.",
		});

		const aliceResult1 = await renderMemoryProjection("alice");
		expect(aliceResult1.content).toContain("alice-s1");

		const bobResult1 = await renderMemoryProjection("bob");
		expect(bobResult1.content).toContain("bob-s1");

		getDbAccessor().withWriteTx((db) => {
			db.prepare("DELETE FROM memory_artifacts WHERE session_id = ? AND agent_id = ?").run("alice-s2", "alice");
		});

		const aliceResult2 = await renderMemoryProjection("alice");

		const bobResult2 = await renderMemoryProjection("bob");
		expect(bobResult2.content).toContain("bob-s1");

		expect(aliceResult2.content).not.toContain("bob-s1");
		expect(bobResult2.content).not.toContain("alice-s1");
	});

	it("concurrent reindexMemoryArtifacts calls for the same agent are serialized via single-flight", async () => {
		await addSummary({ sessionId: "flight-1", project: "/home/u/p", minutesAgo: 1 });
		await addSummary({ sessionId: "flight-2", project: "/home/u/p", minutesAgo: 2 });
		await addSummary({ sessionId: "flight-3", project: "/home/u/p", minutesAgo: 3 });

		const a = reindexMemoryArtifacts("default");
		const b = reindexMemoryArtifacts("default");
		const c = reindexMemoryArtifacts("default");

		await Promise.all([a, b, c]);

		const rows = getDbAccessor().withReadDb((db) => {
			return db
				.prepare("SELECT DISTINCT session_id FROM memory_artifacts WHERE agent_id = 'default' ORDER BY session_id")
				.all() as Array<{ session_id: string }>;
		});
		const ids = rows.map((r) => r.session_id);
		expect(ids).toContain("flight-1");
		expect(ids).toContain("flight-2");
		expect(ids).toContain("flight-3");
	});

	it("concurrent reindexMemoryArtifacts for different agents complete through the serialized queue", async () => {
		await writeSummaryArtifact({
			agentId: "x",
			sessionId: "x-s1",
			sessionKey: "x-s1",
			project: "/home/u/p",
			harness: "codex",
			capturedAt: new Date(Date.now() - 60_000).toISOString(),
			startedAt: new Date(Date.now() - 60_000).toISOString(),
			endedAt: new Date(Date.now() - 60_000).toISOString(),
			summary: "X session work.",
		});
		await writeSummaryArtifact({
			agentId: "y",
			sessionId: "y-s1",
			sessionKey: "y-s1",
			project: "/home/u/p",
			harness: "codex",
			capturedAt: new Date(Date.now() - 120_000).toISOString(),
			startedAt: new Date(Date.now() - 120_000).toISOString(),
			endedAt: new Date(Date.now() - 120_000).toISOString(),
			summary: "Y session work.",
		});

		const [, ,] = await Promise.all([reindexMemoryArtifacts("x"), reindexMemoryArtifacts("y")]);

		const xRows = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT session_id FROM memory_artifacts WHERE agent_id = 'x'").all() as Array<{
					session_id: string;
				}>,
		);
		const yRows = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT session_id FROM memory_artifacts WHERE agent_id = 'y'").all() as Array<{
					session_id: string;
				}>,
		);
		expect(xRows.some((r) => r.session_id === "x-s1")).toBe(true);
		expect(yRows.some((r) => r.session_id === "y-s1")).toBe(true);
	});

	it("serializes concurrent global and scoped reindexMemoryArtifacts calls", async () => {
		await writeSummaryArtifact({
			agentId: "global-a",
			sessionId: "global-a-s1",
			sessionKey: "global-a-s1",
			project: "/home/u/p",
			harness: "codex",
			capturedAt: new Date(Date.now() - 60_000).toISOString(),
			startedAt: new Date(Date.now() - 60_000).toISOString(),
			endedAt: new Date(Date.now() - 60_000).toISOString(),
			summary: "Global A session work.",
		});
		await writeSummaryArtifact({
			agentId: "global-b",
			sessionId: "global-b-s1",
			sessionKey: "global-b-s1",
			project: "/home/u/p",
			harness: "codex",
			capturedAt: new Date(Date.now() - 120_000).toISOString(),
			startedAt: new Date(Date.now() - 120_000).toISOString(),
			endedAt: new Date(Date.now() - 120_000).toISOString(),
			summary: "Global B session work.",
		});

		await Promise.all([reindexMemoryArtifacts(), reindexMemoryArtifacts("global-a")]);

		const rows = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT agent_id, session_id FROM memory_artifacts WHERE session_id IN (?, ?)")
					.all("global-a-s1", "global-b-s1") as Array<{
					agent_id: string;
					session_id: string;
				}>,
		);

		expect(rows.some((r) => r.agent_id === "global-a" && r.session_id === "global-a-s1")).toBe(true);
		expect(rows.some((r) => r.agent_id === "global-b" && r.session_id === "global-b-s1")).toBe(true);
	});
});

describe("reindexMemoryArtifacts batch staging", () => {
	beforeAll(async () => {
		process.env.SIGNET_PATH = dir;
		await resetWorkspace();
	});

	afterAll(async () => {
		await closeTestDatabase();
	});

	it("threshold-crossing items are cached — second reindex is a no-op", async () => {
		const count = 30;
		const promises: Promise<void>[] = [];
		for (let i = 0; i < count; i++) {
			promises.push(
				addSummary({
					sessionId: `batch-staging-${String(i).padStart(3, "0")}`,
					project: "/home/test/batch-staging",
					minutesAgo: i + 1,
				}),
			);
		}
		await Promise.all(promises);
		getDbAccessor().withWriteTx((db) => {
			db.prepare("DELETE FROM memory_artifacts WHERE agent_id = ?").run("default");
		});

		await reindexMemoryArtifacts("default");

		const afterFirst = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						`SELECT source_path, updated_at FROM memory_artifacts
						 WHERE agent_id = ? AND session_id LIKE 'batch-staging-%'
						 ORDER BY source_path ASC`,
					)
					.all("default") as Array<{ source_path: string; updated_at: string }>,
		);
		expect(afterFirst.length).toBeGreaterThan(50);
		await Bun.sleep(5);
		await reindexMemoryArtifacts("default");

		const afterSecond = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						`SELECT source_path, updated_at FROM memory_artifacts
						 WHERE agent_id = ? AND session_id LIKE 'batch-staging-%'
						 ORDER BY source_path ASC`,
					)
					.all("default") as Array<{ source_path: string; updated_at: string }>,
		);

		expect(afterSecond).toEqual(afterFirst);
	});

	it("stamps corrupt pre-epoch mtimes as the index time, not the DOS-epoch sentinel (#1149)", async () => {
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: "/vault/notes/sentinel.md",
			sourceKind: "source_obsidian_markdown",
			harness: "obsidian",
			content: "sentinel artifact evidence",
			sourceMtimeMs: Date.parse("1980-01-01T06:00:00.000Z"),
		});
		const sentinel = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						`SELECT captured_at, source_mtime_ms AS sourceMtimeMs FROM memory_artifacts
					 WHERE agent_id = 'default' AND source_path = ?`,
					)
					.get("/vault/notes/sentinel.md") as { captured_at: string; sourceMtimeMs: number } | undefined,
		);
		expect(sentinel).toBeDefined();
		if (sentinel === undefined) throw new Error("sentinel artifact row missing");
		expect(Date.parse(sentinel.captured_at)).toBeGreaterThan(Date.parse("2025-01-01T00:00:00.000Z"));
		expect(sentinel.sourceMtimeMs).toBe(Date.parse("1980-01-01T06:00:00.000Z"));
		await indexExternalMemoryArtifact({
			agentId: "default",
			sourcePath: "/vault/notes/real.md",
			sourceKind: "source_obsidian_markdown",
			harness: "obsidian",
			content: "real artifact evidence",
			sourceMtimeMs: Date.parse("2026-05-24T00:00:00.000Z"),
		});
		const real = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT captured_at FROM memory_artifacts WHERE agent_id = 'default' AND source_path = ?")
					.get("/vault/notes/real.md") as { captured_at: string } | undefined,
		);
		expect(real?.captured_at).toBe("2026-05-24T00:00:00.000Z");
	});
});
