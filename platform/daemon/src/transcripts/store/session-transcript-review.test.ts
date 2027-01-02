import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolveWorkspaceLayout } from "@signet/core";
import { openConnection } from "@signet/core-binding";
import { logger } from "../../runtime/logging/logger";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import * as runtime from "../../db/owner/runtime";
import { DbOwnerError } from "../../db/owner/client";
import { deleteSessionTranscript, updateTranscriptLifecycle } from "./lifecycle";
import {
	admitSessionTranscriptInDb,
	getStoredSessionTranscriptInfoAsync,
	updateTranscriptLifecycleInTx,
	upsertSessionTranscriptAsync,
	deleteSessionTranscriptOwned,
	deleteSessionTranscriptInTx,
	filterTranscriptRecordsInDb,
} from "./session-transcripts";
import { bypassSession, isSessionBypassed } from "../../sessions/tracker";
import { writeCanonicalTranscriptFromSnapshot } from "../capture/capture";
import { canonicalTranscriptPath } from "./jsonl";
import { writeSummaryArtifact, indexCanonicalTranscriptJsonl } from "../../sources/lifecycle/memory-lineage";
import { seedColdCopy } from "../../../test-support/cold-fixture";
import { localPrincipal } from "../../auth/principal";
import { normalizeSessionKey } from "../../sessions/end-state";
import { createHookUpload, getHookUpload, hookUploadScope, hookUploadStaging } from "../capture/hook-uploads";
import { enqueueTranscriptCaptureJob } from "../capture/worker";
import { normalizeSessionTranscript } from "./normalization";
import { redactTranscriptFileBatch } from "./files";
import { commitCompactionFixture } from "../../../test-support/compaction";

let root = "";
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "transcript-review-"));
	mkdirSync(join(root, "memory"));
	process.env.SIGNET_PATH = root;
	await initTestDbAccessor(join(root, "memory", "memories.db"));
});
afterEach(async () => {
	await closeDbAccessor();
	rmSync(root, { recursive: true, force: true });
});

async function deleted(key: string, live = false): Promise<void> {
	await upsertSessionTranscriptAsync(
		key,
		"User: deleted turn",
		"claude-code",
		null,
		"review",
		"2020-01-01T00:00:00.000Z",
	);
	let result = await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
		...(live ? { live: { harness: "claude-code", project: null } } : {}),
	});
	for (let i = 0; result.status === "pending" && i < 20; i++)
		result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: key,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
	expect(result.status).toBe("complete");
}

test("skill reconciliation uses its completion time instead of the deletion watermark", async () => {
	const key = "reconcile-time";
	await upsertSessionTranscriptAsync(key, "User: evidence", "codex", null, "review", "2020-01-01T00:00:00.000Z");
	const input = {
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
		basePath: root,
	};
	await getDbAccessor().withWriteTxAsync((db) => {
		db.exec(
			"INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,mentions,created_at,updated_at) VALUES ('s','web-search','web-search','skill','review',0,'2020','2020')",
		);
		db.exec(
			"INSERT INTO skill_meta(entity_id,agent_id,source,installed_at,fs_path,use_count,last_used_at,updated_at) VALUES ('s','review','signet','2020','/skills/web-search',1,'2020','2020')",
		);
		db.exec(
			"INSERT INTO skill_invocations(id,skill_name,agent_id,source,latency_ms,success,created_at,session_id,origin) VALUES ('i','web-search','review','agent',0,1,'2020','reconcile-time','scan')",
		);
		expect(deleteSessionTranscriptInTx(db, input, root, 0).status).toBe("pending");
		db.exec(
			"UPDATE session_transcript_deletions SET watermark = '2020-01-01T00:00:00.000Z' WHERE agent_id = 'review' AND session_key = 'reconcile-time'",
		);
	});
	const before = new Date().toISOString();
	let result = await deleteSessionTranscript(input);
	for (let i = 0; result.status === "pending" && i < 20; i++) result = await deleteSessionTranscript(input);
	expect(result.status).toBe("complete");
	const row = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT use_count,last_used_at,updated_at FROM skill_meta WHERE entity_id = 's'").get(),
	);
	expect(row).toMatchObject({ use_count: 0, last_used_at: null });
	if (typeof row?.updated_at !== "string") throw new Error("Missing skill reconciliation time");
	expect(row.updated_at >= before).toBe(true);
	expect(row.updated_at <= new Date().toISOString()).toBe(true);
});

test("deletion waits for admitted summary writers before reporting completion", async () => {
	const key = "blocked-summary";
	await upsertSessionTranscriptAsync(key, "User: evidence", "codex", null, "review", "2020-01-01T00:00:00.000Z");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const writer = writeSummaryArtifact({
		agentId: "review",
		sessionKey: key,
		sessionId: key,
		project: null,
		harness: "codex",
		capturedAt: "2020-01-01T00:00:00.000Z",
		startedAt: null,
		endedAt: null,
		summary: "private summary evidence",
		provider: {
			name: "test",
			generate: async () => {
				entered.resolve();
				return release.promise;
			},
			available: async () => true,
		},
	}).then(
		() => null,
		(error: unknown) => error,
	);
	await entered.promise;
	let completed = false;
	const deletion = deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	}).then((result) => {
		completed = result.status === "complete";
		return result;
	});
	try {
		await new Promise<void>((resolve) => setTimeout(resolve, 100));
		expect(completed).toBe(false);
	} finally {
		release.resolve("Private summary evidence was recorded.");
		await writer;
		await deletion;
	}
	let result = await deletion;
	for (let i = 0; result.status === "pending" && i < 20; i++)
		result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: key,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
	expect(result.status).toBe("complete");
	const rows = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT source_path FROM memory_artifacts WHERE agent_id = 'review' AND session_key = ?").all(key),
	);
	expect(rows).toEqual([]);
	const files = readdirSync(resolveWorkspaceLayout(root).transcripts, { recursive: true }).filter(
		(name): name is string => typeof name === "string" && name.endsWith(".md"),
	);
	for (const file of files)
		expect(readFileSync(join(resolveWorkspaceLayout(root).transcripts, file), "utf8")).not.toContain(
			"private summary evidence",
		);
});

test.each([false, true])(
	"shorter replay is fenced without blacklisting a divergent prefix, canonicalOnly=%s",
	async (canonicalOnly) => {
		const key = `short-replay-${canonicalOnly}`;
		const identity = { basePath: root, agentId: "review", sessionKey: key, harness: `short-${canonicalOnly}` };
		if (canonicalOnly) {
			await writeCanonicalTranscriptFromSnapshot({
				...identity,
				transcript: "User: A\nAssistant: B",
				rawTranscript: "User: A\nAssistant: B",
				capturedAt: "2020-01-01T00:00:00.000Z",
			});
		} else {
			await upsertSessionTranscriptAsync(
				key,
				"User: A\nAssistant: B",
				identity.harness,
				null,
				"review",
				"2020-01-01T00:00:00.000Z",
			);
		}
		let result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: key,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
			...(canonicalOnly ? { live: { harness: identity.harness, project: null } } : {}),
		});
		for (let i = 0; result.status === "pending" && i < 20; i++)
			result = await deleteSessionTranscript({
				agentId: "review",
				sessionKey: key,
				hard: false,
				changedBy: "test",
				principal: { kind: "local" } as const,
			});
		expect(result.status).toBe("complete");
		await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "end" });
		await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "start" });
		await upsertSessionTranscriptAsync(key, "User: A", identity.harness, null, "review", new Date().toISOString());
		expect(await getStoredSessionTranscriptInfoAsync(key, "review")).toBeUndefined();
		expect(
			await writeCanonicalTranscriptFromSnapshot({
				...identity,
				transcript: "User: A",
				rawTranscript: "User: A",
				capturedAt: new Date().toISOString(),
			}),
		).toBeNull();
		await upsertSessionTranscriptAsync(
			key,
			"User: A\nUser: C",
			identity.harness,
			null,
			"review",
			new Date().toISOString(),
		);
		expect((await getStoredSessionTranscriptInfoAsync(key, "review"))?.content).toBe("User: A\nUser: C");
	},
);

test("lease expiry returns retryable pending while a slow summary writer drains", async () => {
	const key = "slow-summary";
	await upsertSessionTranscriptAsync(key, "User: evidence", "codex", null, "review", "2020-01-01T00:00:00.000Z");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const writer = writeSummaryArtifact({
		agentId: "review",
		sessionKey: key,
		sessionId: key,
		project: null,
		harness: "codex",
		capturedAt: "2020-01-01T00:00:00.000Z",
		startedAt: null,
		endedAt: null,
		summary: "slow summary",
		provider: {
			name: "test",
			available: async () => true,
			generate: async () => {
				entered.resolve();
				return release.promise;
			},
		},
	});
	await entered.promise;
	try {
		expect(
			await deleteSessionTranscript({
				agentId: "review",
				sessionKey: key,
				hard: false,
				changedBy: "test",
				principal: { kind: "local" } as const,
			}),
		).toMatchObject({ status: "pending", pendingReason: expect.stringContaining("lease") });
	} finally {
		release.resolve("A slow summary was recorded.");
		await writer;
	}
	expect(
		await deleteSessionTranscript({
			agentId: "review",
			sessionKey: key,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		}),
	).toMatchObject({ status: "complete" });
}, 30_000);

test("journal allocation follows the last owner high-water despite a backward clock", async () => {
	const key = "owner-high-water";
	await deleted(key, true);
	const high = 8_000_000_000_000_000;
	await getDbAccessor().withWriteTxAsync((db) =>
		db
			.prepare(
				"UPDATE session_transcript_deletions SET lifecycle_intent_seq = ? WHERE agent_id = 'review' AND session_key = ?",
			)
			.run(high, key),
	);
	const status = await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "status" });
	expect(status).toMatchObject({ lifecycleIntentSeq: high });
	const clock = spyOn(Date, "now").mockReturnValue(1);
	const offline = spyOn(runtime, "dbOwnerTranscriptOperation").mockRejectedValueOnce(new Error("offline"));
	try {
		await expect(updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "end" })).rejects.toThrow(
			"offline",
		);
	} finally {
		clock.mockRestore();
		offline.mockRestore();
	}
	expect(await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "start" })).toMatchObject({
		generation: 2,
		bypassed: false,
	});
});

test("completing deletion invalidates only DB-registered pending temps for the same file", async () => {
	const path = join(root, "shared.jsonl");
	const first = JSON.stringify({ agent_id: "review", session_key: "temp-a", content: "first" }) + "\n";
	const second = JSON.stringify({ agent_id: "review", session_key: "temp-b", content: "second" }) + "\n";
	writeFileSync(path, first + second);
	const pending = await redactTranscriptFileBatch({
		basePath: root,
		path,
		agentId: "review",
		sessionKey: "temp-b",
		generation: 1,
		checkpoint: null,
	});
	const checkpoint = JSON.stringify(pending.checkpoint);
	await getDbAccessor().withWriteTxAsync((db) => {
		for (const key of ["temp-a", "temp-b"]) {
			db.prepare(
				"INSERT INTO session_transcript_deletions (agent_id,session_key,watermark,phase) VALUES ('review',?,'2020-01-01','files')",
			).run(key);
			db.prepare(
				"INSERT INTO session_transcript_delete_files (agent_id,session_key,generation,path,checkpoint) VALUES ('review',?,1,?,?)",
			).run(key, path, key === "temp-b" ? checkpoint : null);
		}
	});
	expect(
		await deleteSessionTranscript({
			agentId: "review",
			sessionKey: "temp-a",
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		}),
	).toMatchObject({ status: "complete" });
	expect(readFileSync(path, "utf8")).toBe(second);
	expect(readdirSync(root).filter((name) => name.includes(".delete-"))).toEqual([]);
	expect(
		await deleteSessionTranscript({
			agentId: "review",
			sessionKey: "temp-b",
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		}),
	).toMatchObject({ status: "complete" });
	expect(readFileSync(path, "utf8")).toBe("");
});

test("one normalized hard delete removes both stored forms and preserves other scopes", async () => {
	const at = "2020-01-01T00:00:00.000Z";
	const principal = localPrincipal();
	const targetIds: string[] = [];
	let keptId = "";
	for (const [agentId, key] of [
		["review", "x"],
		["review", "session:x"],
		["review", "y"],
		["other", "x"],
	]) {
		const transcript = `User: question ${agentId} ${key}\nAssistant: answer ${agentId} ${key}`;
		const body = Buffer.from(transcript);
		const sha = createHash("sha256").update(body).digest("hex");
		const upload = await createHookUpload(principal, agentId, {
			sessionKey: key,
			harness: "codex",
			totalBytes: body.length,
			sha256: sha,
			boundary: "turn",
		});
		const row = await getHookUpload(principal, upload.id);
		const scope = hookUploadScope(row);
		await hookUploadStaging.append({ ...scope, generation: row.upload_generation }, 0, body, sha);
		await hookUploadStaging.seal({ ...scope, generation: row.upload_generation });
		expect(
			await enqueueTranscriptCaptureJob(getDbAccessor(), {
				agentId,
				harness: "codex",
				sessionKey: key,
				sessionId: key,
				project: null,
				transcript: "",
				capturedAt: at,
				endedAt: null,
				basePath: root,
				workspaceRoots: [root],
				upload: scope,
				uploadBytes: body.length,
				expectedSourceSha256: sha,
			}),
		).not.toBeNull();
		await upsertSessionTranscriptAsync(key, transcript, "codex", null, agentId, at);
		await writeCanonicalTranscriptFromSnapshot({
			basePath: root,
			agentId,
			harness: "codex",
			sessionKey: key,
			sessionId: key,
			transcript,
			rawTranscript: transcript,
			capturedAt: at,
		});
		await indexCanonicalTranscriptJsonl({
			agentId,
			sessionId: key,
			sessionKey: key,
			project: null,
			harness: "codex",
			capturedAt: at,
			startedAt: null,
			endedAt: null,
			transcript,
		});
		const summaryId = `summary-${agentId}-${key}`;
		expect(
			await commitCompactionFixture(await runtime.getDbOwnerForAccessor(getDbAccessor()), {
				author: { userId: null, credential: "local" },
				agentId,
				sessionKey: key,
				harness: "codex",
				project: null,
				summary: `Summary ${agentId} ${key}`,
				summaryId,
				now: at,
			}),
		).toBe(true);
		await getDbAccessor().withWriteTxAsync((db) => seedColdCopy(db, summaryId, "test", key));
		if (agentId === "review" && key !== "y") targetIds.push(upload.id);
		if (key === "y") keptId = upload.id;
	}
	const queries: Record<string, string> = {};
	for (const table of [
		"session_transcripts",
		"transcript_capture_jobs",
		"memory_artifacts",
		"session_summaries",
		"hook_transcript_uploads",
		"hook_transcript_heads",
		"hook_transcript_receipts",
	])
		queries[table] =
			`SELECT * FROM ${table} WHERE agent_id='other' OR (agent_id='review' AND session_key='y') ORDER BY agent_id`;
	for (const table of ["memories", "memories_cold"])
		queries[table] =
			`SELECT * FROM ${table} WHERE agent_id='other' OR (agent_id='review' AND source_id='y') ORDER BY agent_id`;
	queries.hook_transcript_chunks = `SELECT * FROM hook_transcript_chunks WHERE agent_id='other' OR (agent_id='review' AND file_id='${keptId}') ORDER BY agent_id`;
	const before = await getDbAccessor().withReadDbAsync((db) =>
		Object.fromEntries(Object.entries(queries).map(([table, sql]) => [table, db.prepare(sql).all()])),
	);
	for (const rows of Object.values(before)) expect(rows.length).toBeGreaterThan(0);
	await getDbAccessor().withReadDbAsync((db) => {
		for (const table of Object.keys(queries))
			expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 4 });
	});
	const path = canonicalTranscriptPath(root, "codex");
	const keptLines =
		readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => {
				if (!line) return false;
				const row: unknown = JSON.parse(line);
				return (
					typeof row === "object" &&
					row !== null &&
					"agent_id" in row &&
					(row.agent_id === "other" || ("session_key" in row && row.session_key === "y"))
				);
			})
			.join("\n") + "\n";
	const key = normalizeSessionKey("session:x");
	let result = await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: true,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	for (let i = 0; result.status === "pending" && i < 40; i++)
		result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: key,
			hard: true,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
	expect(result.status).toBe("complete");
	const after = await getDbAccessor().withReadDbAsync((db) =>
		Object.fromEntries(
			Object.keys(queries).map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY agent_id`).all()]),
		),
	);
	expect(after).toEqual(before);
	expect(readFileSync(path, "utf8")).toBe(keptLines);
	await getDbAccessor().withReadDbAsync((db) => {
		for (const id of targetIds)
			expect(db.prepare("SELECT file_id FROM hook_transcript_chunks WHERE file_id=?").all(id)).toEqual([]);
		expect(
			db
				.prepare(
					"SELECT id FROM session_transcript_deleted_sources WHERE agent_id='review' AND session_key='x' AND kind='hook-upload'",
				)
				.all(),
		).toEqual([]);
	});
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "end" });
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "start" });
	for (const form of ["x", "session:x"]) {
		const replay = `User: question review ${form}\nAssistant: answer review ${form}`;
		await upsertSessionTranscriptAsync(form, replay, "codex", null, "review", new Date().toISOString());
		expect(await getStoredSessionTranscriptInfoAsync(form, "review")).toBeUndefined();
	}
});

test.each([
	{},
	{ project: "atlas" },
	{ readScope: { reach: { kind: "own", agentId: "review" }, compartments: "all", projects: ["atlas"] } },
	{ readScope: { reach: { kind: "own", agentId: "review" }, compartments: "all", projects: null } },
] satisfies readonly Partial<import("./lifecycle").TranscriptDeleteInput>[])(
	"deletion rejects conflicting alias projects before changing evidence: %j",
	async (scope) => {
		for (const [key, project] of [
			["project-alias", "atlas"],
			["session:project-alias", "borealis"],
		] as const)
			await upsertSessionTranscriptAsync(key, `User: ${project}`, "codex", project, "review", "2020-01-01");
		await closeDbAccessor();
		await initTestDbAccessor(join(root, "memory", "memories.db"));
		const before = await getDbAccessor().withReadDbAsync((db) =>
			db.prepare("SELECT * FROM session_transcripts ORDER BY session_key").all(),
		);
		expect(
			await deleteSessionTranscript({
				agentId: "review",
				sessionKey: "project-alias",
				hard: true,
				changedBy: "test",
				principal: { kind: "local" } as const,
				...scope,
			}),
		).toEqual({ status: "not_found" });
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT * FROM session_transcripts ORDER BY session_key").all(),
			),
		).toEqual(before);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT session_key FROM session_transcript_deletions").all(),
			),
		).toEqual([]);
	},
);

test("deletion permits a null alias project but rejects a different project scope", async () => {
	await upsertSessionTranscriptAsync("mixed-project", "User: first", "codex", null, "review", "2020-01-01");
	await upsertSessionTranscriptAsync("session:mixed-project", "User: second", "codex", "p", "review", "2020-01-01");
	const input = {
		agentId: "review",
		sessionKey: "mixed-project",
		hard: true,
		changedBy: "test",
		principal: { kind: "local" } as const,
	};
	const readScope = { reach: { kind: "own", agentId: "review" }, compartments: "all", projects: ["q"] } as const;
	expect(await deleteSessionTranscript({ ...input, readScope })).toEqual({ status: "not_found" });
	expect(
		await getDbAccessor().withReadDbAsync((db) => db.prepare("SELECT session_key FROM session_transcripts").all()),
	).toHaveLength(2);
	let result = await deleteSessionTranscript(input);
	for (let i = 0; result.status === "pending" && i < 20; i++) result = await deleteSessionTranscript(input);
	expect(result).toMatchObject({ status: "complete", counts: { transcripts: 2 } });
	expect(
		await getDbAccessor().withReadDbAsync((db) => db.prepare("SELECT session_key FROM session_transcripts").all()),
	).toEqual([]);
});

test.each(["scope-alias", "session:scope-alias"])(
	"deletion requires read scope admission for every alias row: %s",
	async (hidden) => {
		for (const key of ["scope-alias", "session:scope-alias"])
			await upsertSessionTranscriptAsync(key, "User: private", "codex", "atlas", "review", "2020-01-01");
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare("INSERT INTO compartments(id,key) VALUES (91,'alias-private')").run();
			db.prepare("UPDATE session_transcripts SET compartment_id=91 WHERE agent_id='review' AND session_key=?").run(
				hidden,
			);
		});
		const before = await getDbAccessor().withReadDbAsync((db) =>
			db.prepare("SELECT * FROM session_transcripts ORDER BY session_key").all(),
		);
		const scope = { reach: { kind: "own", agentId: "review" }, compartments: [], projects: ["atlas"] } as const;
		for (const readScope of [
			scope,
			{ ...scope, compartments: "all", projects: ["borealis"] },
			{ ...scope, reach: { kind: "own", agentId: "other" }, compartments: "all" },
		] satisfies readonly import("../../recall/scope/read-scope").ReadScope[])
			expect(
				await deleteSessionTranscript({
					agentId: "review",
					sessionKey: "scope-alias",
					hard: true,
					changedBy: "test",
					principal: { kind: "local" } as const,
					readScope,
				}),
			).toEqual({ status: "not_found" });
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT * FROM session_transcripts ORDER BY session_key").all(),
			),
		).toEqual(before);
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT session_key FROM session_transcript_deletions").all(),
			),
		).toEqual([]);
		const allowed = { ...scope, compartments: "all" } as const;
		let result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: "scope-alias",
			hard: true,
			changedBy: "test",
			principal: { kind: "local" } as const,
			readScope: allowed,
		});
		for (let i = 0; result.status === "pending" && i < 20; i++)
			result = await deleteSessionTranscript({
				agentId: "review",
				sessionKey: "scope-alias",
				hard: true,
				changedBy: "test",
				principal: { kind: "local" } as const,
				readScope: allowed,
			});
		expect(result).toMatchObject({ status: "complete", counts: { transcripts: 2 } });
	},
);

test("deletion uses the longest matching harness prefix and preserves other scopes", async () => {
	const harnesses = ["claude-code", "codex"];
	const kept = new Map<string, string>();
	for (const [index, harness] of harnesses.entries()) {
		const key = index === 0 ? "multi-harness" : "session:multi-harness";
		for (const [agentId, sessionKey] of [
			["review", key],
			["review", "unrelated"],
			["other", key],
		] as const) {
			const transcript = `User: shared ${agentId}\n${index === 0 ? "" : "Assistant: longer deleted prefix"}`.trim();
			await upsertSessionTranscriptAsync(sessionKey, transcript, harness, null, agentId, "2020-01-01");
			await writeCanonicalTranscriptFromSnapshot({
				basePath: root,
				agentId,
				harness,
				sessionKey,
				transcript,
				rawTranscript: transcript,
				capturedAt: "2020-01-01T00:00:00.000Z",
			});
		}
		const path = canonicalTranscriptPath(root, harness);
		kept.set(
			path,
			readFileSync(path, "utf8")
				.split("\n")
				.filter((line) => {
					if (!line) return false;
					const record: unknown = JSON.parse(line);
					if (typeof record !== "object" || record === null || !("agent_id" in record) || !("session_key" in record))
						throw new Error("Invalid canonical fixture record");
					return record.agent_id !== "review" || record.session_key !== key;
				})
				.join("\n") + "\n",
		);
	}
	expect(
		await getDbAccessor().withReadDbAsync((db) => db.prepare("SELECT source_path FROM memory_artifacts").all()),
	).toEqual([]);
	for (const [index, harness] of harnesses.entries())
		await upsertSessionTranscriptAsync(
			index === 0 ? "multi-harness" : "session:multi-harness",
			"User: shared review",
			harness,
			null,
			"review",
			"2020-01-01",
		);
	let result = await deleteSessionTranscript({
		agentId: "review",
		sessionKey: "multi-harness",
		hard: true,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	for (let i = 0; result.status === "pending" && i < 20; i++)
		result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: "multi-harness",
			hard: true,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
	expect(result).toMatchObject({ status: "complete", counts: { transcripts: 2 } });
	for (const [path, content] of kept) expect(readFileSync(path, "utf8")).toBe(content);
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: "multi-harness", action: "end" });
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: "multi-harness", action: "start" });
	for (const [index, harness] of harnesses.entries()) {
		const key = index === 0 ? "multi-harness" : "session:multi-harness";
		const transcript = `User: shared review\n${index === 0 ? "" : "Assistant: longer deleted prefix\n"}Assistant: fresh ${harness}`;
		expect(
			(
				await writeCanonicalTranscriptFromSnapshot({
					basePath: root,
					agentId: "review",
					harness,
					sessionKey: key,
					transcript,
					rawTranscript: transcript,
					capturedAt: new Date().toISOString(),
				})
			)?.text,
		).toBe(`Assistant: fresh ${harness}`);
	}
});

test("upload bindings disappear atomically before interrupted chunk cleanup resumes", async () => {
	const path = join(root, "interrupted.db");
	const input = {
		basePath: root,
		agentId: "review",
		sessionKey: "interrupted",
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	};
	let db = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
	const sha = "a".repeat(64);
	try {
		const keys = ["interrupted", "session:interrupted"];
		for (const key of keys) {
			const id = `upload-${key}`;
			db.prepare(
				"INSERT INTO session_transcripts (agent_id,session_key,content,harness,created_at) VALUES ('review',?,'User: private','codex','2020-01-01')",
			).run(key);
			db.prepare(
				"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,storage_state) VALUES (?,'review','alice','connector_key','key-a','codex',?,?,40,40,'consumed')",
			).run(id, key, sha);
			db.prepare(
				"INSERT INTO hook_transcript_heads (agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,closed) VALUES ('review',?,'alice','codex',?,40,?,1)",
			).run(key, id, sha);
			for (let i = 0; i < 40; i++)
				db.prepare(
					"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES ('review',?,0,?,?,?)",
				).run(id, i, sha, Buffer.from("x"));
		}
		await expect(
			deleteSessionTranscriptOwned(
				db,
				input,
				root,
				(op) => {
					const result = db.transaction(op)();
					if (!db.prepare("SELECT 1 FROM session_transcripts").get()) throw new Error("interrupted after commit");
					return result;
				},
				Date.now() + 5000,
			),
		).rejects.toThrow("interrupted after commit");
		expect(db.prepare("SELECT session_key FROM hook_transcript_heads").all()).toEqual([]);
		expect(db.prepare("SELECT session_key FROM hook_transcript_uploads").all()).toEqual([]);
		expect(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks").get()).toEqual({
			count: 40 * keys.length,
		});
		db.close();
		db = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
		let result = await deleteSessionTranscriptOwned(db, input, root, (op) => db.transaction(op)(), Date.now() + 5000);
		for (let i = 0; result.status === "pending" && i < 20; i++)
			result = await deleteSessionTranscriptOwned(db, input, root, (op) => db.transaction(op)(), Date.now() + 5000);
		expect(result).toMatchObject({
			status: "complete",
			counts: { transcripts: keys.length, hookUploadRows: (40 + 2) * keys.length },
		});
		expect(db.prepare("SELECT file_id FROM hook_transcript_chunks").all()).toEqual([]);
	} finally {
		db.close();
	}
});

test("an intent at or behind the owner high-water logs the hashed key and both sequences", () => {
	const db = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	try {
		db.prepare(
			"INSERT INTO session_transcript_deletions (agent_id,session_key,watermark,lifecycle_intent_seq) VALUES ('review','skip-intent','2020-01-01',42)",
		).run();
		updateTranscriptLifecycleInTx(db, {
			agentId: "review",
			sessionKey: "skip-intent",
			action: "status",
			intents: [{ seq: 41, action: "end", at: "2020-01-01" }],
		});
		expect(warn).toHaveBeenCalledWith("transcripts", expect.stringContaining("Skipped lifecycle intent"), {
			keyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
			intentSeq: 41,
			ownerSeq: 42,
		});
	} finally {
		warn.mockRestore();
		db.close();
	}
});

test("receipt count remains authoritative when positional rows extend past its boundary", async () => {
	const key = "receipt-count";
	await upsertSessionTranscriptAsync(
		key,
		"User: first\nUser: second",
		"codex",
		null,
		"review",
		"2020-01-01T00:00:00.000Z",
	);
	await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "start" });
	await getDbAccessor().withWriteTxAsync((db) =>
		db
			.prepare("INSERT INTO session_transcript_deleted_positions VALUES ('review',?,1,'row',3,'uncommitted-prefix')")
			.run(key),
	);
	await upsertSessionTranscriptAsync(
		key,
		"User: first\nUser: second\nUser: fresh",
		"codex",
		null,
		"review",
		new Date().toISOString(),
	);
	expect((await getStoredSessionTranscriptInfoAsync(key, "review"))?.content).toBe("User: fresh");
});

test("a source read with its tool output is matched to receipts written without it", async () => {
	const key = "receipt-form";
	await upsertSessionTranscriptAsync(
		key,
		"User: first\nUser: second",
		"claude-code",
		null,
		"review",
		"2020-01-01T00:00:00.000Z",
	);
	await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	const output = { type: "tool_result", tool_use_id: "toolu_1", content: "output" };
	const rawTranscript = [
		[output, { type: "text", text: "first" }],
		[output],
		[output, { type: "text", text: "second" }],
		"fresh",
	]
		.map((content) => JSON.stringify({ message: { role: "user", content } }))
		.join("\n");
	for (const toolOutput of [false, true]) {
		const transcript = normalizeSessionTranscript("claude-code", rawTranscript, undefined, toolOutput);
		const kept = getDbAccessor().withReadDb((db) =>
			filterTranscriptRecordsInDb(db, {
				agentId: "review",
				sessionKey: key,
				harness: "claude-code",
				transcript,
				rawTranscript,
				toolOutput,
			}),
		);
		expect(kept).toBe("User: fresh");
	}
});

test("partial deletion reimports the same source fingerprint and retains its new suffix", async () => {
	const { signetExportV1Adapter } = await import("../import/adapter");
	const { buildCompletedTranscriptCommit, commitCompletedTranscriptBatchInTx } = await import("../import/commit");
	const commit = buildCompletedTranscriptCommit(
		signetExportV1Adapter.parse({
			source: "signet",
			id: "partial-source",
			agent_id: "review",
			session_key: "partial-source",
			harness: "codex",
			project: null,
			timestamp: new Date(Date.now() + 60_000).toISOString(),
			message_count: 2,
			messages: [
				{ role: "user", content: "old" },
				{ role: "assistant", content: "post-watermark turn" },
			],
		}),
		{
			author: { userId: null, credential: "local" },
			agentId: "review",
			sourceId: "source-partial",
			sourceRecordId: "record-partial",
		},
	);
	const apply = () => getDbAccessor().withWriteTxAsync((db) => commitCompletedTranscriptBatchInTx(db, [commit]));
	expect(
		await getDbAccessor().withWriteTxAsync((db) =>
			commitCompletedTranscriptBatchInTx(db, [{ ...commit, messages: commit.messages.slice(0, 1) }]),
		),
	).toMatchObject([{ outcome: "imported" }]);
	let result = await deleteSessionTranscript({
		agentId: "review",
		sessionKey: commit.canonicalKey,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	for (let i = 0; result.status === "pending" && i < 20; i++)
		result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: commit.canonicalKey,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
	expect(result.status).toBe("complete");
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: commit.canonicalKey, action: "start" });
	expect(await apply()).toMatchObject([{ outcome: "imported" }]);
	expect((await getStoredSessionTranscriptInfoAsync(commit.canonicalKey, "review"))?.content).toBe(
		"Assistant: post-watermark turn",
	);
	const identity = await getDbAccessor().withReadDbAsync((db) =>
		db
			.prepare(
				"SELECT conversation_fingerprint,content_hash FROM transcript_import_conversations WHERE agent_id = ? AND external_identity = ?",
			)
			.get(commit.agentId, commit.externalIdentity),
	);
	expect(identity).toMatchObject({ conversation_fingerprint: commit.contentHash });
	expect(identity).not.toMatchObject({ content_hash: commit.contentHash });
});

test("filtered imports preserve system tool unknown roles and literal User lines", async () => {
	const key = "message-roles";
	await upsertSessionTranscriptAsync(key, "User: old", "codex", null, "review", "2020-01-01T00:00:00.000Z");
	await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "start" });
	const { signetExportV1Adapter } = await import("../import/adapter");
	const { buildCompletedTranscriptCommit, commitCompletedTranscriptBatchInTx } = await import("../import/commit");
	const kept = [
		{ role: "assistant", content: "retained reply" },
		{ role: "system", content: "system directive" },
		{ role: "tool", content: "result\nUser: literal output" },
		{ role: "unknown", content: "unclassified" },
	];
	const commit = buildCompletedTranscriptCommit(
		signetExportV1Adapter.parse({
			source: "signet",
			id: key,
			agent_id: "review",
			session_key: key,
			harness: "codex",
			project: null,
			timestamp: new Date().toISOString(),
			message_count: 5,
			messages: [{ role: "user", content: "old" }, ...kept],
		}),
		{
			author: { userId: null, credential: "local" },
			agentId: "review",
			sourceId: "source-roles",
			sourceRecordId: "record-roles",
		},
	);
	expect(
		await getDbAccessor().withWriteTxAsync((db) => commitCompletedTranscriptBatchInTx(db, [commit])),
	).toMatchObject([{ outcome: "imported" }]);
	expect((await getStoredSessionTranscriptInfoAsync(commit.canonicalKey, "review"))?.content).toBe(
		"Assistant: retained reply\nSystem: system directive\nTool: result\nUser: literal output\nunclassified",
	);
	expect(
		await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare("SELECT turn_count FROM session_transcripts WHERE agent_id=? AND session_key=?")
				.get("review", commit.canonicalKey),
		),
	).toEqual({ turn_count: kept.length });
});

test("deletion maintenance never replays a completed receipt against a new generation", async () => {
	const { resumeSessionTranscriptDeletions } = await import("./session-transcripts");
	const key = "finished-receipt";
	await upsertSessionTranscriptAsync(key, "User: removed", "claude", null, "review", "2020-01-01T00:00:00Z");
	const deletion = await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: true,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	expect(deletion.status).toBe("complete");
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "start" });
	await upsertSessionTranscriptAsync(
		key,
		"User: surviving generation",
		"claude",
		null,
		"review",
		new Date(Date.now() + 1000).toISOString(),
	);
	expect((await getStoredSessionTranscriptInfoAsync(key, "review"))?.content).toBe("User: surviving generation");
	await resumeSessionTranscriptDeletions(getDbAccessor(), ["", ""]);
	expect((await getStoredSessionTranscriptInfoAsync(key, "review"))?.content).toBe("User: surviving generation");
});

test("paged turn rows and legacy text leave the same replay fence", async () => {
	const { buildCompletedTranscriptCommit, commitCompletedTranscriptBatchInTx } = await import("../import/commit");
	const { filterTranscriptRecordsInDb } = await import("./session-transcripts");
	const messages = [
		{ role: "user", content: "aé".repeat(195_000) },
		{ role: "assistant", content: "old reply \n" },
	] as const;
	const text = `User: ${messages[0].content}\nAssistant: ${messages[1].content}`;
	const commit = buildCompletedTranscriptCommit(
		{
			source: "signet",
			id: "replay-parity",
			agent_id: "review",
			session_key: "row-oracle",
			harness: "claude",
			project: null,
			timestamp: "2020-01-01T00:00:00Z",
			messages,
			message_count: messages.length,
		},
		{ author: { userId: null, credential: "local" }, agentId: "review", sourceId: "parity", sourceRecordId: "row" },
	);
	await getDbAccessor().withWriteTxAsync((db) => {
		commitCompletedTranscriptBatchInTx(db, [commit]);
		db.prepare(
			"INSERT INTO session_transcripts(agent_id,session_key,content,harness,created_at) VALUES ('review','legacy-oracle',?,'claude','2020-01-01')",
		).run(text);
	});
	for (const sessionKey of [commit.canonicalKey, "legacy-oracle"]) {
		let result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey,
			hard: true,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
		for (let i = 0; i < 8 && result.status === "pending"; i++)
			result = await deleteSessionTranscript({
				agentId: "review",
				sessionKey,
				hard: true,
				changedBy: "test",
				principal: { kind: "local" } as const,
			});
		expect(result.status).toBe("complete");
	}
	await getDbAccessor().withReadDbAsync((db) => {
		const receipts = db
			.prepare(
				"SELECT record_count,record_hash FROM session_transcript_deleted_prefixes WHERE agent_id='review' AND origin='row' ORDER BY session_key",
			)
			.all();
		expect(receipts).toHaveLength(2);
		expect(receipts[0]).toEqual(receipts[1]);
		expect(receipts[0]).toMatchObject({ record_count: 2 });
		for (const sessionKey of [commit.canonicalKey, "legacy-oracle"])
			expect(
				filterTranscriptRecordsInDb(db, {
					agentId: "review",
					sessionKey,
					harness: "claude",
					transcript: text,
					rawTranscript: text,
				}),
			).toBe("");
	});
});

test("journaled lifecycle intent survives restart and a backward clock", () => {
	const workspace = join(root, "restart-clock");
	mkdirSync(join(workspace, "memory"), { recursive: true });
	const module = (path: string): string => new URL(`${path}.ts`, import.meta.url).href;
	const setup = `
		import { closeDbAccessor, getDbAccessor } from ${JSON.stringify(module("../../db/owner/accessor"))};
		import { initTestDbAccessor } from ${JSON.stringify(module("../../../test-support/joined-accessor"))};
		import { deleteSessionTranscript, updateTranscriptLifecycle } from ${JSON.stringify(module("./lifecycle"))};
		import { upsertSessionTranscriptAsync } from ${JSON.stringify(module("./session-transcripts"))};
		import { withTranscriptLifecycleIntents } from ${JSON.stringify(module("./lifecycle-intents"))};
		import { dbOwnerTranscriptOperation, getDbOwnerForAccessor } from ${JSON.stringify(module("../../db/owner/runtime"))};
		await initTestDbAccessor(process.env.SIGNET_PATH + "/memory/memories.db");
		const input = { agentId: "clock", sessionKey: "restart-clock" };
		const clock = Date.now;
	`;
	const phases = [
		`await upsertSessionTranscriptAsync(input.sessionKey, "User: old", "codex", null, input.agentId, "2020-01-01T00:00:00.000Z");
		await deleteSessionTranscript({ ...input, hard: false, changedBy: "test", principal: { kind: "local" }, live: { harness: "codex", project: null } });
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		Date.now = () => clock() + 60_000;
		try { await withTranscriptLifecycleIntents({ ...input, action: "end" }, async () => { throw new Error("offline"); }); } catch (error) { if (error.message !== "offline") throw error; }
		Date.now = clock;
		await updateTranscriptLifecycle({ ...input, action: "status" });`,
		`Date.now = () => clock() - 60_000;
		try { await withTranscriptLifecycleIntents({ ...input, action: "start" }, async () => { Date.now = clock; throw new Error("offline"); }); } catch (error) { if (error.message !== "offline") throw error; }
		Date.now = clock;
		console.log(JSON.stringify(await updateTranscriptLifecycle({ ...input, action: "status" })));`,
	];
	for (const [index, phase] of phases.entries()) {
		const child = spawnSync(
			process.execPath,
			["--eval", `${setup}${phase}\nawait closeDbAccessor(); process.exit(0);`],
			{
				env: { ...process.env, SIGNET_PATH: workspace },
				encoding: "utf8",
				timeout: 20_000,
			},
		);
		expect(child.stderr).not.toContain("error:");
		expect(child.status).toBe(0);
		if (index === 1)
			expect(JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "null")).toMatchObject({
				generation: 2,
				bypassed: false,
			});
	}
}, 45_000);

test("a rejected final artifact upsert removes the file and surfaces rejection", async () => {
	const key = "final-artifact-gate";
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const writer = writeSummaryArtifact({
		agentId: "review",
		sessionKey: key,
		sessionId: key,
		project: null,
		harness: "codex",
		capturedAt: "2020-01-01T00:00:00.000Z",
		startedAt: null,
		endedAt: null,
		summary: "final gate private summary",
		provider: {
			name: "test",
			generate: async () => {
				entered.resolve();
				return release.promise;
			},
			available: async () => true,
		},
	}).then(
		() => null,
		(error: unknown) => error,
	);
	await entered.promise;
	try {
		await getDbAccessor().withWriteTxAsync((db) =>
			db
				.prepare(
					"INSERT INTO session_transcript_deletions (agent_id,session_key,watermark,phase) VALUES ('review',?,'2021-01-01T00:00:00.000Z','files')",
				)
				.run(key),
		);
	} finally {
		release.resolve("The private summary was recorded.");
	}
	expect(await writer).toBeInstanceOf(Error);
	const directory = resolveWorkspaceLayout(root).transcripts;
	for (const file of readdirSync(directory, { recursive: true })) {
		if (typeof file === "string" && file.endsWith(".md"))
			expect(readFileSync(join(directory, file), "utf8")).not.toContain("final gate private summary");
	}
	expect(
		await getDbAccessor().withReadDbAsync((db) =>
			db
				.prepare(
					"SELECT source_path FROM memory_artifacts WHERE agent_id = 'review' AND session_key = ? AND source_kind = 'summary'",
				)
				.all(key),
		),
	).toEqual([]);
});

test("compaction summaries isolate agents sharing a key and timestamp", async () => {
	const now = new Date().toISOString();
	for (const agentId of ["summary-a", "summary-b"]) {
		expect(
			await commitCompactionFixture(await runtime.getDbOwnerForAccessor(getDbAccessor()), {
				author: { userId: null, credential: "local" },
				agentId,
				sessionKey: "shared-compaction",
				harness: "codex",
				project: null,
				summary: agentId,
				summaryId: `memory-${agentId}`,
				now,
			}),
		).toBe(true);
	}
	const rows = await getDbAccessor().withReadDbAsync((db) =>
		db
			.prepare(
				"SELECT agent_id,content FROM session_summaries WHERE session_key = 'shared-compaction' ORDER BY agent_id",
			)
			.all(),
	);
	expect(rows).toEqual([
		{ agent_id: "summary-a", content: "summary-a" },
		{ agent_id: "summary-b", content: "summary-b" },
	]);
});

test("the DB owner rejects a compaction project different from its transcript", async () => {
	const now = new Date().toISOString();
	const agentId = "summary-owner";
	const sessionKey = "compaction-owner-project";
	const owner = await runtime.getDbOwnerForAccessor(getDbAccessor());
	await upsertSessionTranscriptAsync(sessionKey, "User: evidence", "codex", "atlas", agentId, now);
	const base = {
		author: { userId: null, credential: "local" },
		agentId,
		sessionKey,
		harness: "codex",
		summary: "owner boundary summary",
		now,
	};
	await expect(commitCompactionFixture(owner, { ...base, project: "wrong", summaryId: "unresolved" })).rejects.toThrow(
		"scope",
	);
	expect(await commitCompactionFixture(owner, { ...base, project: "atlas", summaryId: "resolved" })).toBe(true);
	expect(
		await getDbAccessor().withReadDbAsync((db) =>
			db.prepare("SELECT id, project FROM memories WHERE agent_id = 'summary-owner' ORDER BY id").all(),
		),
	).toEqual([{ id: "resolved", project: "atlas" }]);
});

test("a live turn refused by transcript admission is refused by every later admission", async () => {
	const ops = ["start", "end", "delete"] as const;
	const sequences: (typeof ops)[number][][] = [];
	for (const first of ops) {
		sequences.push([first]);
		for (const second of ops) sequences.push([first, second]);
	}
	const apply = async (key: string, op: (typeof ops)[number]) => {
		if (op !== "delete") return updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: op });
		let result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: key,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
		for (let i = 0; result.status === "pending" && i < 20; i++)
			result = await deleteSessionTranscript({
				agentId: "review",
				sessionKey: key,
				hard: false,
				changedBy: "test",
				principal: { kind: "local" } as const,
			});
	};
	const transitions = { refused: 0, admittedThenRefused: 0 };
	for (const initial of ["fresh", "deleted", "reopened"] as const) {
		for (const [index, sequence] of sequences.entries()) {
			const key = `monotone-${initial}-${index}`;
			if (initial === "fresh")
				await upsertSessionTranscriptAsync(key, "User: open", "codex", null, "review", "2020-01-01T00:00:00.000Z");
			else await deleted(key, true);
			if (initial === "reopened") await apply(key, "start");
			await Bun.sleep(2);
			const capturedAt = new Date().toISOString();
			await Bun.sleep(2);
			const admit = () =>
				getDbAccessor().withReadDbAsync(async (db) =>
					admitSessionTranscriptInDb(db, { agentId: "review", sessionKey: key, live: true, capturedAt }),
				);
			const decisions = [await admit()];
			for (const op of sequence) {
				await apply(key, op);
				await Bun.sleep(2);
				decisions.push(await admit());
			}
			const refusedAt = decisions.indexOf(false);
			if (refusedAt < 0) continue;
			transitions.refused++;
			if (refusedAt > 0) transitions.admittedThenRefused++;
			expect({ initial, sequence, decisions: decisions.slice(refusedAt) }).toEqual({
				initial,
				sequence,
				decisions: decisions.slice(refusedAt).map(() => false),
			});
		}
	}
	expect(transitions.refused).toBeGreaterThan(0);
	expect(transitions.admittedThenRefused).toBeGreaterThan(0);
});

test("pending deletion remembers an explicit start until cleanup completes", async () => {
	await getDbAccessor().withWriteTxAsync(async (db) => {
		db.prepare(
			"INSERT INTO session_transcript_deletions (agent_id,session_key,watermark,phase,ended,blocked) VALUES ('review','pending-start','2020-01-01T00:00:00.000Z','files',1,1)",
		).run();
		updateTranscriptLifecycleInTx(db, { agentId: "review", sessionKey: "pending-start", action: "start" });
		const result = await deleteSessionTranscriptOwned(
			db,
			{
				basePath: root,
				agentId: "review",
				sessionKey: "pending-start",
				hard: false,
				changedBy: "test",
				principal: { kind: "local" } as const,
			},
			root,
			(op) => op(),
			Date.now() + 2000,
		);
		expect(result.status).toBe("complete");
		expect(
			admitSessionTranscriptInDb(db, {
				agentId: "review",
				sessionKey: "pending-start",
				live: true,
				capturedAt: new Date().toISOString(),
			}),
		).toBe(true);
	});
});

test("an end cancels a start still waiting for deletion cleanup", async () => {
	await getDbAccessor().withWriteTxAsync(async (db) => {
		db.prepare(
			"INSERT INTO session_transcript_deletions (agent_id,session_key,watermark,phase,ended,blocked) VALUES ('review','pending-ended','2020-01-01T00:00:00.000Z','files',1,1)",
		).run();
		updateTranscriptLifecycleInTx(db, { agentId: "review", sessionKey: "pending-ended", action: "start" });
		updateTranscriptLifecycleInTx(db, { agentId: "review", sessionKey: "pending-ended", action: "end" });
		await deleteSessionTranscriptOwned(
			db,
			{
				basePath: root,
				agentId: "review",
				sessionKey: "pending-ended",
				hard: false,
				changedBy: "test",
				principal: { kind: "local" } as const,
			},
			root,
			(op) => op(),
			Date.now() + 2000,
		);
		expect(
			admitSessionTranscriptInDb(db, {
				agentId: "review",
				sessionKey: "pending-ended",
				live: true,
				capturedAt: new Date().toISOString(),
			}),
		).toBe(false);
	});
});

test("status does not clear a user bypass after key reuse", async () => {
	await deleted("user-bypass");
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: "user-bypass", action: "start" });
	bypassSession("user-bypass", { allowUnknown: true }, "review");
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: "user-bypass", action: "status" });
	expect(isSessionBypassed("user-bypass", "review")).toBe(true);
});

test("an end intent survives owner timeout and is applied before a later start", async () => {
	await deleted("timeout-end", true);
	const failure = spyOn(runtime, "dbOwnerTranscriptOperation").mockRejectedValueOnce(
		new DbOwnerError("DB_OWNER_DEADLINE", "test deadline"),
	);
	try {
		await expect(
			updateTranscriptLifecycle({ agentId: "review", sessionKey: "timeout-end", action: "end" }),
		).rejects.toThrow("test deadline");
	} finally {
		failure.mockRestore();
	}
	expect(
		await updateTranscriptLifecycle({ agentId: "review", sessionKey: "timeout-end", action: "start" }),
	).toMatchObject({ generation: 2, bypassed: false });
});

test("a resumed snapshot stores only new undated records in the row and canonical file", async () => {
	await deleted("resume-records");
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: "resume-records", action: "start" });
	const transcript = "User: deleted turn\nAssistant: new reply";
	await upsertSessionTranscriptAsync(
		"resume-records",
		transcript,
		"claude-code",
		null,
		"review",
		new Date().toISOString(),
	);
	expect((await getStoredSessionTranscriptInfoAsync("resume-records", "review"))?.content).toBe("Assistant: new reply");
	const output = await writeCanonicalTranscriptFromSnapshot({
		basePath: root,
		agentId: "review",
		harness: "claude-code",
		sessionKey: "resume-records",
		rawTranscript: transcript,
		transcript,
		capturedAt: new Date().toISOString(),
	});
	expect(output?.text).toBe("Assistant: new reply");
	const records = readFileSync(canonicalTranscriptPath(root, "claude-code"), "utf8");
	expect(records).not.toContain("deleted turn");
	expect(records).toContain("new reply");
});

test("positional replay removes only the deleted prefix, not repeated new turns", async () => {
	for (const replay of [true, false]) {
		const key = `repeated-ok-${replay}`;
		await upsertSessionTranscriptAsync(key, "User: old\nUser: ok", "codex", null, "review", "2020-01-01T00:00:00.000Z");
		await deleteSessionTranscript({
			agentId: "review",
			sessionKey: key,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
		await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "start" });
		const transcript = replay ? "User: old\nUser: ok\nUser: ok" : "User: ok";
		await upsertSessionTranscriptAsync(key, transcript, "codex", null, "review", new Date().toISOString());
		expect((await getStoredSessionTranscriptInfoAsync(key, "review"))?.content).toBe("User: ok");
		expect(
			(
				await writeCanonicalTranscriptFromSnapshot({
					basePath: root,
					agentId: "review",
					harness: "codex",
					sessionKey: key,
					rawTranscript: transcript,
					transcript,
					capturedAt: new Date().toISOString(),
				})
			)?.text,
		).toBe("User: ok");
	}
});

test("successive deletions retain positional receipts without rejecting new live duplicates", async () => {
	const key = "successive-prefix";
	const lifecycle = (action: "start" | "end") =>
		updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action });
	await upsertSessionTranscriptAsync(key, "User: first", "codex", null, "review", "2020-01-01T00:00:00.000Z");
	await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	expect(await lifecycle("start")).toMatchObject({ generation: 2 });
	await upsertSessionTranscriptAsync(
		key,
		"User: first\nAssistant: second",
		"codex",
		null,
		"review",
		new Date().toISOString(),
	);
	await lifecycle("end");
	const { appendCanonicalLiveTranscriptTurns } = await import("../capture/capture");
	expect(
		await appendCanonicalLiveTranscriptTurns({
			basePath: root,
			agentId: "review",
			sessionKey: key,
			harness: "codex",
			userMessage: "late after end",
		}),
	).toBe(false);
	await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	expect(await lifecycle("start")).toMatchObject({ generation: 3 });
	await upsertSessionTranscriptAsync(
		key,
		"User: first\nAssistant: second\nUser: first",
		"codex",
		null,
		"review",
		new Date().toISOString(),
	);
	expect((await getStoredSessionTranscriptInfoAsync(key, "review"))?.content).toBe("User: first");
	expect(
		await appendCanonicalLiveTranscriptTurns({
			basePath: root,
			agentId: "review",
			sessionKey: key,
			harness: "codex",
			userMessage: "first",
		}),
	).toBe(true);
});

test("normal lifecycle sessions leave no intent journal files", async () => {
	for (let i = 0; i < 5; i++) {
		await updateTranscriptLifecycle({ agentId: "normal", sessionKey: `session-${i}`, action: "start" });
		await updateTranscriptLifecycle({ agentId: "normal", sessionKey: `session-${i}`, action: "end" });
	}
	const directory = join(root, ".daemon", "transcript-lifecycle-intents");
	expect(existsSync(directory) ? readdirSync(directory) : []).toEqual([]);
});

test("legacy session-id-only artifacts are discovered and removed only for the owning agent", async () => {
	const path = join(root, "legacy-only.md");
	writeFileSync(path, "---\nagent_id: review\nsession_id: legacy-only\n---\nUser: legacy evidence\n");
	await upsertSessionTranscriptAsync(
		"legacy-only",
		"User: legacy evidence",
		"claude-code",
		null,
		"review",
		"2020-01-01T00:00:00.000Z",
	);
	await getDbAccessor().withWriteTxAsync((db) => {
		for (const agent of ["review", "unrelated"])
			db.prepare(
				"INSERT INTO memory_artifacts (agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,content,updated_at) VALUES (?,?,?,'transcript','legacy-only','token','2020-01-01','legacy evidence','2020-01-01')",
			).run(agent, "legacy-only.md", "hash");
	});
	let result = await deleteSessionTranscript({
		agentId: "review",
		sessionKey: "legacy-only",
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	for (let i = 0; result.status === "pending" && i < 20; i++)
		result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: "legacy-only",
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
	expect(result.status).toBe("complete");
	expect(existsSync(path)).toBe(false);
	const rows = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT agent_id FROM memory_artifacts WHERE source_path='legacy-only.md'").all(),
	);
	expect(rows).toEqual([{ agent_id: "unrelated" }]);
});

test("inline transcript deletion uses the write handle rather than the read facade", async () => {
	await upsertSessionTranscriptAsync(
		"inline-write",
		"User: inline",
		"claude-code",
		null,
		"review",
		"2020-01-01T00:00:00.000Z",
	);
	const accessor = getDbAccessor();
	const read = await accessor.withReadDbAsync((db) => db);
	const scoped = {
		close: (): void => {},
		withReadDb: <T>(fn: (db: typeof read) => T): T => fn({ prepare: read.prepare.bind(read) }),
		withReadDbAsync: accessor.withReadDbAsync.bind(accessor),
		withWriteDbAsync: accessor.withWriteDbAsync.bind(accessor),
		withWriteTxAsync: accessor.withWriteTxAsync.bind(accessor),
	};
	const prior = process.env.SIGNET_DB_OWNER_WORKER;
	process.env.SIGNET_DB_OWNER_WORKER = "1";
	let owner: Awaited<ReturnType<typeof runtime.getDbOwnerForAccessor>>;
	try {
		owner = await runtime.getDbOwnerForAccessor(scoped);
	} finally {
		if (prior === undefined) delete process.env.SIGNET_DB_OWNER_WORKER;
		else process.env.SIGNET_DB_OWNER_WORKER = prior;
	}
	const result = await runtime.dbOwnerTranscriptOperation(
		owner,
		{
			kind: "session_transcript_delete",
			input: {
				basePath: root,
				agentId: "review",
				sessionKey: "inline-write",
				hard: false,
				changedBy: "test",
				principal: { kind: "local" } as const,
			},
		},
		{ operation: "test.inline-delete", lane: "write", deadlineMs: 2000 },
	);
	expect(result).toMatchObject({ status: "complete" });
	expect(await getStoredSessionTranscriptInfoAsync("inline-write", "review")).toBeUndefined();
});

test("canonical-only records leave a scoped positional prefix that rejects replay", async () => {
	const identity = {
		basePath: root,
		agentId: "canonical-owner",
		harness: "canonical-hash",
		sessionKey: "canonical-only",
		rawTranscript: "User: canonical secret",
		transcript: "User: canonical secret",
		capturedAt: "2020-01-01T00:00:00.000Z",
	};
	await writeCanonicalTranscriptFromSnapshot(identity);
	let result = await deleteSessionTranscript({
		agentId: identity.agentId,
		sessionKey: identity.sessionKey,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
		live: { harness: identity.harness, project: null },
	});
	for (let i = 0; result.status === "pending" && i < 20; i++)
		result = await deleteSessionTranscript({
			agentId: identity.agentId,
			sessionKey: identity.sessionKey,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
	expect(result.status).toBe("complete");
	await updateTranscriptLifecycle({ agentId: identity.agentId, sessionKey: identity.sessionKey, action: "end" });
	await updateTranscriptLifecycle({ agentId: identity.agentId, sessionKey: identity.sessionKey, action: "start" });
	const replay = "User: canonical secret\nAssistant: fresh after canonical";
	expect(
		(
			await writeCanonicalTranscriptFromSnapshot({
				...identity,
				rawTranscript: replay,
				transcript: replay,
				capturedAt: new Date().toISOString(),
			})
		)?.text,
	).toBe("Assistant: fresh after canonical");
	await upsertSessionTranscriptAsync(
		identity.sessionKey,
		"User: canonical secret",
		"canonical-hash",
		null,
		"different-owner",
		new Date().toISOString(),
	);
	expect((await getStoredSessionTranscriptInfoAsync(identity.sessionKey, "different-owner"))?.content).toBe(
		"User: canonical secret",
	);
});

test("deletion completes beyond 65536 records without a hash receipt limit", async () => {
	const transcript = Array.from({ length: 65537 }, (_, i) => `User: bounded record ${i}`).join("\n");
	await upsertSessionTranscriptAsync(
		"hash-budget",
		transcript,
		"bounded-hashes",
		null,
		"review",
		"2020-01-01T00:00:00.000Z",
	);
	let result = await deleteSessionTranscript({
		agentId: "review",
		sessionKey: "hash-budget",
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	for (let i = 0; result.status === "pending" && i < 4_000; i++)
		result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: "hash-budget",
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
	expect(result.status).toBe("complete");
	expect(await getStoredSessionTranscriptInfoAsync("hash-budget", "review")).toBeUndefined();
}, 60_000);

test.each([true, false])("reimport admits repeated new turns with replay=%s", async (replay) => {
	const key = `resume-import-${replay}`;
	await upsertSessionTranscriptAsync(
		key,
		"User: old\nUser: ok",
		"claude-code",
		null,
		"review",
		"2020-01-01T00:00:00.000Z",
	);
	await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "start" });
	const { signetExportV1Adapter } = await import("../import/adapter");
	const { buildCompletedTranscriptCommit, commitCompletedTranscriptBatchInTx } = await import("../import/commit");
	const messages = (replay ? ["old", "ok", "ok"] : ["ok"]).map((content) => ({ role: "user", content }));
	const commit = buildCompletedTranscriptCommit(
		signetExportV1Adapter.parse({
			source: "signet",
			id: key,
			harness: "claude-code",
			agent_id: "review",
			session_key: key,
			project: null,
			timestamp: new Date().toISOString(),
			message_count: messages.length,
			messages,
		}),
		{
			author: { userId: null, credential: "local" },
			agentId: "review",
			sourceId: "fixture-source",
			sourceRecordId: `fixture-record-${replay}`,
		},
	);
	const result = await getDbAccessor().withWriteTxAsync((db) => commitCompletedTranscriptBatchInTx(db, [commit]));
	expect(result).toMatchObject([{ outcome: "imported" }]);
	expect((await getStoredSessionTranscriptInfoAsync(commit.canonicalKey, "review"))?.content).toBe("User: ok");
});

test("legacy-only mixed provenance is marked stale without touching pinned memories", async () => {
	await upsertSessionTranscriptAsync(
		"legacy-mixed",
		"User: source",
		"mixed",
		null,
		"review",
		"2020-01-01T00:00:00.000Z",
	);
	await getDbAccessor().withWriteTxAsync((db) => {
		for (const pinned of [0, 1]) {
			const id = `legacy-mixed-${pinned}`;
			db.prepare(
				"INSERT INTO memories (id,content,type,agent_id,source_id,source_type,created_at,updated_at,pinned) VALUES (?,'mixed evidence','fact','review','legacy-mixed','transcript','2020-01-01','2020-01-01',?)",
			).run(id, pinned);
			db.prepare(
				"INSERT INTO derived_memory_sources (derived_memory_id,source_kind,source_id,agent_id,created_at) VALUES (?,'artifact','unrelated-source','review','2020-01-01')",
			).run(id);
		}
	});
	let result = await deleteSessionTranscript({
		agentId: "review",
		sessionKey: "legacy-mixed",
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	for (let i = 0; result.status === "pending" && i < 20; i++)
		result = await deleteSessionTranscript({
			agentId: "review",
			sessionKey: "legacy-mixed",
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		});
	expect(result.status).toBe("complete");
	const rows = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT pinned,stale_at,source_id FROM memories WHERE id LIKE 'legacy-mixed-%' ORDER BY pinned").all(),
	);
	expect(rows[0]).toMatchObject({ pinned: 0, source_id: null, stale_at: expect.any(String) });
	expect(rows[1]).toMatchObject({ pinned: 1, source_id: null, stale_at: null });
});

test("post-watermark records survive a matching deleted prefix", async () => {
	const key = "fresh-dated-prefix";
	const transcript = "User: hello\nAssistant: hi";
	await upsertSessionTranscriptAsync(key, transcript, "claude-code", null, "review", "2020-01-01T00:00:00.000Z");
	await deleteSessionTranscript({
		agentId: "review",
		sessionKey: key,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	});
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: key, action: "start" });
	const timestamp = new Date(Date.now() + 1000).toISOString();
	const raw = [
		{ role: "user", content: "hello", timestamp },
		{ role: "assistant", content: "hi", timestamp },
		{ role: "user", content: "more", timestamp },
	]
		.map((record) => JSON.stringify(record))
		.join("\n");
	await upsertSessionTranscriptAsync(
		key,
		normalizeSessionTranscript("claude-code", raw),
		"claude-code",
		null,
		"review",
		timestamp,
		getDbAccessor(),
		{ rawTranscript: raw },
	);
	expect((await getStoredSessionTranscriptInfoAsync(key, "review"))?.content).toBe(
		"User: hello\nAssistant: hi\nUser: more",
	);
});

test("record timestamps reject pre-watermark replay even when content has changed", async () => {
	await deleted("resume-dated");
	await updateTranscriptLifecycle({ agentId: "review", sessionKey: "resume-dated", action: "start" });
	const raw = [
		JSON.stringify({
			type: "user",
			timestamp: "2020-01-01T00:00:00.000Z",
			message: { role: "user", content: "old changed content" },
		}),
		JSON.stringify({
			type: "assistant",
			timestamp: new Date().toISOString(),
			message: { role: "assistant", content: "fresh dated reply" },
		}),
	].join("\n");
	await upsertSessionTranscriptAsync(
		"resume-dated",
		normalizeSessionTranscript("claude-code", raw),
		"claude-code",
		null,
		"review",
		new Date().toISOString(),
		getDbAccessor(),
		{ rawTranscript: raw },
	);
	expect((await getStoredSessionTranscriptInfoAsync("resume-dated", "review"))?.content).toBe(
		"Assistant: fresh dated reply",
	);
	const output = await writeCanonicalTranscriptFromSnapshot({
		basePath: root,
		agentId: "review",
		harness: "claude-code",
		sessionKey: "resume-dated",
		rawTranscript: raw,
		transcript: normalizeSessionTranscript("claude-code", raw),
		capturedAt: new Date().toISOString(),
	});
	expect(output?.text).toBe("Assistant: fresh dated reply");
	expect(readFileSync(canonicalTranscriptPath(root, "claude-code"), "utf8")).not.toContain("old changed content");
});
