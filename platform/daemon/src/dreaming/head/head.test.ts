import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture.ts";
import { openConnection } from "@signet/core-binding";
import { FTS_BASES, hasPendingFtsAdmissionRepair, localAllReadScope } from "@signet/core";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient, type DbOwnerClient, type DbOwnerSubmitOptions } from "../../db/owner/client";
import { closeDbAccessor, initDbAccessorLite } from "../../db/owner/accessor";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
} from "../../db/maintenance/maintenance";
import type { DbOwnerJob, DbOwnerRequest } from "../../db/owner/protocol";
import { ownerReadOne, ownerRun } from "../../db/owner/sql";
import { withContentPassWrites } from "./owner";
import { readCuratedMemoryHead, requestMemoryHead, writeMemoryHead, type MemoryHeadRequest } from "./head";

async function settleOwnerMaintenance(path: string): Promise<void> {
	const reader = openConnection(path, { networkFilesystem: false, now: new Date().toISOString(), readonly: true });
	try {
		const deadline = Date.now() + 10_000;
		while (FTS_BASES.some((base) => hasPendingFtsAdmissionRepair(reader, base))) {
			if (Date.now() > deadline) throw new Error("owner FTS maintenance did not settle");
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	} finally {
		reader.close();
	}
}

describe("memory head owner runtime", () => {
	let root: string;
	let client: DbOwnerClient;
	const options = { operation: "head-fixture", lane: "write" as const, deadlineMs: 10000 };
	const sql = (query: string, values: readonly unknown[] = []) => ownerRun(client, query, values, options);
	const head = (request: MemoryHeadRequest) =>
		client.submit<Record<string, unknown>>(
			{ kind: "memory_head", request },
			{
				...options,
				lane: request.action === "read" || request.action === "inspect" ? "read" : "write",
			},
		).result;
	const snapshot = (agentId = "default") => head({ action: "read", agentId });
	const pass = (id: string, agentId = "default", compartmentId: number | null = null) =>
		sql(
			"INSERT INTO dreaming_passes (id, agent_id, compartment_id, mode, status) VALUES (?, ?, ?, 'incremental-content', 'running')",
			[id, agentId, compartmentId],
		);
	const partitions = async () => {
		await sql(
			"INSERT INTO classifications(id,name,created_at) VALUES ('hr','HR',datetime('now')),('eng','Engineering',datetime('now')),('other','Other',datetime('now'))",
		);
		await sql(
			"INSERT INTO compartments(id,key,created_at) VALUES (1,'hr',datetime('now')),(2,'eng',datetime('now')),(3,'eng,hr',datetime('now')),(4,'other',datetime('now'))",
		);
		await sql("INSERT INTO compartment_members VALUES (1,'hr'),(2,'eng'),(3,'hr'),(3,'eng'),(4,'other')");
	};
	const submitEntries = (
		passId: string,
		entries: Extract<MemoryHeadRequest, { action: "commit" }>["input"]["entries"],
	) => head({ action: "commit", input: { passId, agentId: "default", entries } });

	const memory = (id: string, content: string, agentId = "default") =>
		sql(
			"INSERT INTO memories (id, content, agent_id, memory_kind, type, visibility, created_at, updated_at) VALUES (?, ?, ?, 'episodic', 'fact', 'private', datetime('now'), datetime('now'))",
			[id, content, agentId],
		);
	async function commit(id: string, text = "Meeting is Tuesday.", agentId = "default") {
		await pass(id, agentId);
		await snapshot(agentId);
		return head({
			action: "commit",
			input: {
				passId: id,
				agentId,
				entries: [{ entryId: "meeting", text, support: [{ source_ref: "memory:meeting", quote: text }] }],
			},
		});
	}

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "signet-head-owner-"));
		mkdirSync(join(root, "memory"));
		client = createDbOwnerClient({ dbPath: join(root, "memory", "memories.db") });
		await client.initialize(root);
		await memory("meeting", "Meeting is Tuesday.");
	});
	afterEach(async () => {
		await closeRegisteredDbOwnerMaintenance();
		await closeDbAccessor();
		await client.close();
		rmSync(root, { recursive: true, force: true });
	});

	const observeHeadRequests = async () => {
		if (!client.health().databaseReady) await client.initialize(root);
		const dbPath = join(root, "memory", "memories.db");
		initDbAccessorLite(
			dbPath,
			"builtin:sqlite-vec",
			() => client.health(),
			() => client.retireWrites(),
		);
		const owner = client;
		const jobs: DbOwnerJob[] = [];
		registerDbOwnerMaintenance(
			createDbOwnerMaintenance({
				dbPath,
				owner: {
					...owner,
					submit<Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions) {
						const handle = owner.submit<Result>(request, options);
						jobs.push(handle.job);
						return handle;
					},
				},
			}),
		);
		return jobs;
	};

	it("reads and inspects completed heads on the read lane while a separate SQLite writer is held", async () => {
		expect(await commit("read-contention")).toMatchObject({ ok: true });
		const target = join(root, "MEMORY.md");
		const content = readFileSync(target, "utf8");
		rmSync(target);
		const dbPath = join(root, "memory", "memories.db");
		const jobs = await observeHeadRequests();
		await settleOwnerMaintenance(dbPath);
		const inspect = () =>
			requestMemoryHead({
				action: "inspect",
				agentId: "default",
				content,
				readScope: localAllReadScope({ kind: "own", agentId: "default" }),
			});
		expect(await inspect()).toMatchObject({ generated: true, status: "current" });
		const epoch = client.health().coreEpoch;
		if (epoch === undefined) throw new Error("Fixture owner epoch required");
		const writer = openConnection(dbPath, {
			networkFilesystem: false,
			lock: "external",
			joinEpoch: epoch,
			now: new Date().toISOString(),
		});
		const version = writer.query("PRAGMA data_version").get();
		writer.exec("CREATE TABLE head_contention_fixture (id INTEGER)");
		writer.exec("BEGIN IMMEDIATE");
		let reading: Promise<unknown> | undefined;
		let finalVersion: unknown;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			reading = Promise.all([readCuratedMemoryHead("default"), inspect()]);
			const result = await Promise.race([
				reading,
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error("head read waited behind external writer")), 750);
				}),
			]);
			expect(result).toMatchObject([
				{ status: "current", content: "- Meeting is Tuesday." },
				{ generated: true, status: "current" },
			]);
			expect(jobs.map((job) => ({ action: job.operation, lane: job.lane }))).toEqual([
				{ action: "memory-head.inspect", lane: "read" },
				{ action: "memory-head.read", lane: "read" },
				{ action: "memory-head.inspect", lane: "read" },
			]);
			expect(existsSync(target)).toBe(false);
		} finally {
			clearTimeout(timer);
			writer.exec("ROLLBACK");
			await reading?.catch(() => undefined);
			finalVersion = writer.query("PRAGMA data_version").get();
			writer.close();
		}
		expect(finalVersion).toEqual(version);
	});

	it("reports pending publication without a database or file write from a read request", async () => {
		const target = join(root, "MEMORY.md");
		mkdirSync(target);
		expect(await commit("pending-read")).toMatchObject({ code: "PUBLICATION_PENDING" });
		rmSync(target, { recursive: true });
		await settleOwnerMaintenance(join(root, "memory", "memories.db"));
		const db = createMigrationDb(join(root, "memory", "memories.db"), { readonly: true });
		const version = db.query("PRAGMA data_version").get();
		try {
			const result = await client.submit(
				{ kind: "memory_head", request: { action: "read", agentId: "default" } },
				{ ...options, lane: "read" },
			).result;
			expect(result).toMatchObject({ publication: "pending", status: "current", revision: 1 });
			expect(existsSync(target)).toBe(false);
			expect(db.query("PRAGMA data_version").get()).toEqual(version);
		} finally {
			db.close();
		}
	});

	for (const authored of [false, true]) {
		it(`recovers durable pending publication through a separate write after restart; authored=${authored}`, async () => {
			const target = join(root, "MEMORY.md");
			mkdirSync(target);
			expect(await commit("restart-pending")).toMatchObject({ code: "PUBLICATION_PENDING" });
			rmSync(target, { recursive: true });
			if (authored) writeFileSync(target, "My authored memory.");
			await client.close();
			client = createDbOwnerClient({ dbPath: join(root, "memory", "memories.db") });
			await client.initialize(root);
			const jobs = await observeHeadRequests();
			const result = await readCuratedMemoryHead("default");
			expect(result).toMatchObject({ status: "current", revision: 1, content: "- Meeting is Tuesday." });
			expect(jobs.map((job) => ({ action: job.operation, lane: job.lane }))).toEqual([
				{ action: "memory-head.read", lane: "read" },
				{ action: "memory-head.publish", lane: "write" },
				{ action: "memory-head.read", lane: "read" },
			]);
			if (authored) {
				expect(result).toMatchObject({
					publication: "pending",
					publicationError: expect.stringContaining("User-authored MEMORY.md preserved"),
				});
				expect(readFileSync(target, "utf8")).toBe("My authored memory.");
			} else {
				expect(result.publication).toBeUndefined();
				expect(readFileSync(target, "utf8")).toContain("- Meeting is Tuesday.");
			}
			expect(
				await ownerReadOne(
					client,
					"SELECT status FROM memory_head_publications WHERE agent_id='default' AND revision=1",
					[],
					options,
				),
			).toEqual({ status: authored ? "pending" : "completed" });
			expect(await ownerReadOne(client, "SELECT COUNT(*) AS count FROM memory_head_revisions", [], options)).toEqual({
				count: 1,
			});
		});
	}

	it("rebuilds a deleted projection and its derived rows from the same agent's revision bytes", async () => {
		expect(await commit("rebuild-default")).toMatchObject({ code: "COMMITTED" });
		await memory("neighbor-evidence", "Neighbor evidence.", "neighbor");
		await pass("rebuild-neighbor", "neighbor");
		expect(
			await head({
				action: "commit",
				input: {
					agentId: "neighbor",
					passId: "rebuild-neighbor",
					entries: [
						{
							entryId: "neighbor",
							text: "Neighbor evidence.",
							support: [{ source_ref: "memory:neighbor-evidence", quote: "Neighbor evidence." }],
						},
					],
				},
			}),
		).toMatchObject({ code: "COMMITTED" });
		const target = join(root, "MEMORY.md");
		const neighbor = join(root, "agents", "neighbor", "MEMORY.md");
		const expected = readFileSync(target);
		const neighborBytes = readFileSync(neighbor);
		rmSync(target);
		await sql("DELETE FROM memory_head_publications WHERE agent_id=?", ["default"]);
		await sql("DELETE FROM memory_md_heads WHERE agent_id=?", ["default"]);
		expect(await snapshot()).toMatchObject({ revision: 0, status: "stale" });
		expect(await head({ action: "publish", agentId: "default" })).toMatchObject({ ok: true, publication: "completed" });
		expect(readFileSync(target)).toEqual(expected);
		expect(readFileSync(neighbor)).toEqual(neighborBytes);
		expect(await snapshot()).toMatchObject({ revision: 1, status: "current", content: "- Meeting is Tuesday." });
		expect(
			await ownerReadOne(client, "SELECT status FROM memory_head_publications WHERE agent_id=?", ["default"], options),
		).toEqual({ status: "completed" });
		expect(await snapshot("neighbor")).toMatchObject({
			revision: 1,
			status: "current",
			content: "- Neighbor evidence.",
		});
	});

	it("invalidates the committing agent's inspection cache without evicting its neighbor", async () => {
		await memory("neighbor-meeting", "Neighbor evidence.", "neighbor");
		await pass("neighbor-head", "neighbor");
		expect(
			await head({
				action: "commit",
				input: {
					agentId: "neighbor",
					passId: "neighbor-head",
					entries: [
						{
							entryId: "neighbor",
							text: "Neighbor evidence.",
							support: [{ source_ref: "memory:neighbor-meeting", quote: "Neighbor evidence." }],
						},
					],
				},
			}),
		).toMatchObject({ code: "COMMITTED" });
		expect(await commit("default-head")).toMatchObject({ code: "COMMITTED" });
		const inspect = (agentId: string) =>
			head({
				action: "inspect",
				agentId,
				content: "",
				readScope: {
					reach: { kind: "own", agentId },
					compartments: [],
					projects: null,
				},
			});
		const cached = () =>
			client.submit<readonly { agent_id: string; cache_key: string }[]>(
				{
					kind: "query",
					statement: { sql: "SELECT agent_id,cache_key FROM temp.signet_head_scopes ORDER BY agent_id", result: "all" },
				},
				options,
			).result;
		expect(await inspect("default")).toMatchObject({ content: "- Meeting is Tuesday." });
		expect(await inspect("neighbor")).toMatchObject({ content: "- Neighbor evidence." });
		const warm = await cached();
		expect(warm.map((row) => row.agent_id)).toEqual(["default", "neighbor"]);
		await pass("default-update");
		expect(
			await submitEntries("default-update", [
				{
					entryId: "meeting",
					text: "Tuesday meeting.",
					support: [{ source_ref: "memory:meeting", quote: "Meeting is Tuesday." }],
				},
			]),
		).toMatchObject({ code: "COMMITTED", revision: 2 });
		expect(await cached()).toEqual(warm.filter((row) => row.agent_id === "neighbor"));
		expect(await inspect("default")).toMatchObject({ content: "- Tuesday meeting." });
		expect(await inspect("neighbor")).toMatchObject({ content: "- Neighbor evidence." });
		expect(await cached()).toEqual(warm);
	});

	it("rejects head commit and publication requests submitted on the read lane", async () => {
		await pass("read-mutation");
		for (const request of [
			{ action: "publish", agentId: "default" },
			{ action: "commit", input: { passId: "read-mutation", agentId: "default", entries: [] } },
		] as const) {
			await expect(
				client.submit({ kind: "memory_head", request }, { ...options, lane: "read" }).result,
			).rejects.toThrow("requires the write lane");
		}
		expect(existsSync(join(root, "MEMORY.md"))).toBe(false);
		expect(await ownerReadOne(client, "SELECT COUNT(*) AS count FROM memory_head_revisions", [], options)).toEqual({
			count: 0,
		});
	});

	for (const labels of [
		[1, null],
		[null, 1],
	]) {
		it(`keeps equal head entry IDs independent in label order ${JSON.stringify(labels)}`, async () => {
			await partitions();
			await memory("secret", "Confidential meeting.");
			await sql("UPDATE memories SET compartment_id=1 WHERE id='secret'");
			for (const label of labels) {
				const id = label === null ? "public" : "secret";
				const text = label === null ? "Meeting is Tuesday." : "Confidential meeting.";
				await pass(id, "default", label);
				expect(
					await submitEntries(id, [
						{
							entryId: "meeting",
							text,
							support: [{ source_ref: `memory:${label === null ? "meeting" : "secret"}`, quote: text }],
						},
					]),
				).toMatchObject({ ok: true, revision: 1 });
			}
			for (const label of labels) {
				const id = label === null ? "public" : "secret";
				const text = label === null ? "Meeting is Tuesday." : "Confidential meeting.";
				expect(await head({ action: "read", agentId: "default", passId: id })).toMatchObject({
					status: "current",
					content: `- ${text}`,
					entries: [{ entry_id: "meeting", canonical_text: text, status: "active" }],
					committedEntries: [
						{
							entryId: "meeting",
							text,
							support: [{ source_ref: `memory:${label === null ? "meeting" : "secret"}`, quote: text }],
						},
					],
				});
			}
			expect(
				await ownerReadOne(
					client,
					`SELECT COUNT(*) AS n FROM evidence_citations
				WHERE derived_kind='head_entry' AND evidence_id='meeting'`,
					[],
					options,
				),
			).toEqual({ n: 1 });
			expect(
				await ownerReadOne(
					client,
					`SELECT COUNT(*) AS n FROM evidence_citations
				WHERE derived_kind='head_entry' AND evidence_id='secret'`,
					[],
					options,
				),
			).toEqual({ n: 1 });
			for (const label of labels) {
				const otherLabel = label === null ? 1 : null;
				const otherPass = label === null ? "secret" : "public";
				const before = await head({ action: "read", agentId: "default", passId: otherPass });
				const otherEntry = await ownerReadOne<{ id: string }>(
					client,
					"SELECT id FROM memory_head_entries WHERE agent_id='default' AND entry_id='meeting' AND compartment_id IS ?",
					[otherLabel],
					options,
				);
				if (!otherEntry) throw new Error("Missing other head entry");
				const otherCitationId = otherEntry.id;
				const citations = await ownerReadOne(
					client,
					`SELECT json_group_array(evidence_id) AS ids
					FROM evidence_citations WHERE derived_kind='head_entry' AND derived_id=?`,
					[otherCitationId],
					options,
				);
				const nextPass = label === null ? "public-next" : "secret-next";
				const text = label === null ? "Meeting is Tuesday." : "Confidential meeting.";
				await pass(nextPass, "default", label);
				expect(
					await submitEntries(nextPass, [
						{
							entryId: "meeting",
							text: `${text} Updated`,
							support: [{ source_ref: `memory:${label === null ? "meeting" : "secret"}`, quote: text }],
						},
					]),
				).toMatchObject({ ok: true, revision: 2 });
				const after = await head({ action: "read", agentId: "default", passId: otherPass });
				expect(after.content).toEqual(before.content);
				expect(after.committedEntries).toEqual(before.committedEntries);
				expect(after.status).toBe("current");
				expect(
					await ownerReadOne(
						client,
						`SELECT json_group_array(evidence_id) AS ids
					FROM evidence_citations WHERE derived_kind='head_entry' AND derived_id=?`,
						[otherCitationId],
						options,
					),
				).toEqual(citations);
				expect(
					await ownerReadOne(
						client,
						`SELECT COUNT(*) AS n FROM memory_head_revisions
					WHERE compartment_id IS ? AND is_current=1`,
						[label],
						options,
					),
				).toEqual({ n: 1 });
			}
			expect(readFileSync(join(root, "MEMORY.md"), "utf8")).not.toContain("Confidential");
		});
	}

	it("keeps classified head streams out of the public projection and public revision fence", async () => {
		await partitions();
		await memory("secret", "Confidential meeting.");
		await sql("UPDATE memories SET compartment_id=1 WHERE id='secret'");
		await pass("public");
		await pass("classified", "default", 1);
		expect(
			await head({
				action: "commit",
				input: {
					agentId: "default",
					passId: "classified",
					entries: [
						{
							entryId: "secret",
							text: "Confidential meeting.",
							support: [{ source_ref: "memory:secret", quote: "Confidential meeting." }],
						},
					],
				},
			}),
		).toMatchObject({ ok: true });
		expect(existsSync(join(root, "MEMORY.md"))).toBe(false);
		expect(await snapshot()).toMatchObject({ revision: 0, content: null, entries: [] });
		expect(await head({ action: "read", agentId: "default", passId: "classified" })).toMatchObject({
			content: "- Confidential meeting.",
			entries: [expect.objectContaining({ entry_id: "secret" })],
		});
		expect(
			await head({
				action: "commit",
				input: {
					agentId: "default",
					passId: "public",
					entries: [
						{
							entryId: "meeting",
							text: "Meeting is Tuesday.",
							support: [{ source_ref: "memory:meeting", quote: "Meeting is Tuesday." }],
						},
					],
				},
			}),
		).toMatchObject({ ok: true, revision: 1 });
		expect(readFileSync(join(root, "MEMORY.md"), "utf8")).not.toContain("Confidential");
		expect(await head({ action: "read", agentId: "default", passId: "classified" })).toMatchObject({
			content: "- Confidential meeting.",
			status: "current",
			readableEntries: [expect.objectContaining({ entry_id: "meeting", compartment_id: null })],
		});
		await sql("UPDATE memories SET content='Revised confidential meeting.' WHERE id='secret'");
		expect(await snapshot()).toMatchObject({ content: "- Meeting is Tuesday.", revision: 1, status: "current" });
		expect(readFileSync(join(root, "MEMORY.md"), "utf8")).not.toContain("Confidential");
	});

	it("validates subset evidence for every source kind and persists pass labels and copy citations", async () => {
		await partitions();
		await memory("subset", "Subset evidence");
		await sql("UPDATE memories SET compartment_id=1 WHERE id='subset'");
		await sql(
			"INSERT INTO memory_artifacts(source_path,source_sha256,source_kind,session_id,session_token,content,agent_id,compartment_id,captured_at,ended_at,updated_at) VALUES ('artifact','sha','note','s','s','Artifact evidence','default',2,datetime('now'),datetime('now'),datetime('now'))",
		);
		await sql(
			"INSERT INTO session_transcripts(session_key,content,agent_id,compartment_id,created_at,completed_at) VALUES ('transcript','Transcript evidence','default',3,datetime('now'),datetime('now'))",
		);
		await sql(
			"INSERT INTO session_summaries(id,content,agent_id,compartment_id,depth,kind,token_count,earliest_at,latest_at,created_at) VALUES ('summary','Summary evidence','default',NULL,0,'session',3,datetime('now'),datetime('now'),datetime('now'))",
		);
		await pass("union", "default", 3);
		const entries = [
			{ entryId: "subset", text: "Subset", support: [{ source_ref: "memory:subset", quote: "Subset evidence" }] },
			{
				entryId: "artifact",
				text: "Artifact",
				support: [{ source_ref: "artifact:artifact", quote: "Artifact evidence" }],
			},
			{
				entryId: "transcript",
				text: "Transcript",
				support: [{ source_ref: "transcript:transcript", quote: "Transcript evidence" }],
			},
			{ entryId: "summary", text: "Summary", support: [{ source_ref: "summary:summary", quote: "Summary evidence" }] },
		];
		expect(await submitEntries("union", entries)).toMatchObject({ ok: true });
		expect(
			await ownerReadOne(
				client,
				"SELECT COUNT(*) AS n FROM memory_head_entries WHERE compartment_id=3 AND pass_id='union'",
				[],
				options,
			),
		).toEqual({ n: 4 });
		expect(
			await ownerReadOne(
				client,
				"SELECT COUNT(*) AS n FROM memory_head_revision_entries e JOIN memory_head_revisions r ON r.id=e.revision_id WHERE e.compartment_id=3 AND r.compartment_id=3 AND e.pass_id='union'",
				[],
				options,
			),
		).toEqual({ n: 4 });
		expect(
			await ownerReadOne(client, "SELECT compartment_id,status FROM memory_head_publications", [], options),
		).toEqual({ compartment_id: 3, status: "completed" });
		expect(
			await ownerReadOne(
				client,
				"SELECT COUNT(*) AS n FROM evidence_citations WHERE derived_kind='head_entry'",
				[],
				options,
			),
		).toEqual({ n: 4 });
		expect(
			await ownerReadOne(
				client,
				"SELECT COUNT(*) AS n FROM evidence_citations WHERE derived_kind='head_revision' AND evidence_kind='attribute'",
				[],
				options,
			),
		).toEqual({ n: 4 });
		await pass("foreign", "other", 3);
		for (const entry of entries)
			expect(
				await head({ action: "commit", input: { agentId: "other", passId: "foreign", entries: [entry] } }),
			).toMatchObject({ ok: false, code: "INVALID_PROVENANCE" });
		await pass("public");
		for (const entry of entries.slice(0, 3))
			expect(await submitEntries("public", [{ ...entry, entryId: `public-${entry.entryId}` }])).toMatchObject({
				ok: false,
				code: "INVALID_PROVENANCE",
			});
		await sql("UPDATE memories SET compartment_id=4 WHERE id='subset'");
		await pass("union-later", "default", 3);
		expect(await submitEntries("union-later", entries)).toMatchObject({ ok: false, code: "INVALID_PROVENANCE" });
	});

	it("keeps new labels separate and rejects stale epochs before durable or file side effects", async () => {
		await partitions();
		expect(await commit("public")).toMatchObject({ ok: true });
		const projection = readFileSync(join(root, "MEMORY.md"), "utf8");
		await pass("classified", "default", 1);
		expect(
			await submitEntries("classified", [
				{
					entryId: "meeting",
					text: "Changed",
					support: [{ source_ref: "memory:meeting", quote: "Meeting is Tuesday." }],
				},
			]),
		).toMatchObject({ ok: true });
		expect(await ownerReadOne(client, "SELECT COUNT(*) AS n FROM memory_head_revisions", [], options)).toEqual({
			n: 2,
		});
		await pass("epoch");
		await sql(
			"INSERT INTO classification_assignments VALUES ('memory','meeting','default','hr','operator',datetime('now'))",
		);
		await expect(
			submitEntries("epoch", [
				{ entryId: "new", text: "Changed", support: [{ source_ref: "memory:meeting", quote: "Meeting is Tuesday." }] },
			]),
		).rejects.toThrow("compartment_mismatch");
		await expect(head({ action: "read", agentId: "default", passId: "epoch" })).rejects.toThrow("compartment_mismatch");
		expect(await ownerReadOne(client, "SELECT COUNT(*) AS n FROM memory_head_revisions", [], options)).toEqual({
			n: 2,
		});
		expect(readFileSync(join(root, "MEMORY.md"), "utf8")).toBe(projection);
	});

	it("keeps same-label revision fencing across owner restart without clobbering another stream", async () => {
		await partitions();
		await pass("winner", "default", 1);
		await pass("loser", "default", 1);
		const entry = {
			entryId: "classified",
			text: "Meeting",
			support: [{ source_ref: "memory:meeting", quote: "Meeting is Tuesday." }],
		};
		expect(await submitEntries("winner", [entry])).toMatchObject({ ok: true, revision: 1 });
		expect(await submitEntries("loser", [entry])).toMatchObject({ ok: false, code: "STALE_HEAD" });
		await client.close();
		client = createDbOwnerClient({ dbPath: join(root, "memory", "memories.db") });
		await client.initialize(root);
		await pass("later", "default", 1);
		expect(await head({ action: "read", agentId: "default", passId: "later" })).toMatchObject({
			content: "- Meeting",
			revision: 1,
		});
		expect(await submitEntries("later", [{ ...entry, text: "Tuesday meeting" }])).toMatchObject({
			ok: true,
			revision: 2,
		});
		expect(await snapshot()).toMatchObject({ content: null, revision: 0 });
		expect(existsSync(join(root, "MEMORY.md"))).toBe(false);
	});

	it("withholds a rendered revision after its cited entry moves to another label", async () => {
		await partitions();
		expect(await commit("original")).toMatchObject({ ok: true });
		const target = join(root, "MEMORY.md");
		const oldFile = readFileSync(target, "utf8");
		await sql("UPDATE memory_head_entries SET compartment_id=1 WHERE entry_id='meeting'");
		await sql("UPDATE memory_head_revision_entries SET compartment_id=1 WHERE entry_id='meeting'");
		rmSync(target);
		expect(await snapshot()).toMatchObject({ content: null, entries: [], status: "stale" });
		expect(
			await head({
				action: "inspect",
				agentId: "default",
				content: oldFile,
				readScope: { reach: { kind: "own", agentId: "default" }, compartments: [], projects: null },
			}),
		).toMatchObject({
			content: null,
			status: "stale",
		});
		expect(existsSync(target)).toBe(false);
	});

	it("advances only the writing pass fence for a same-label evidence edit", async () => {
		await partitions();
		await memory("scoped", "Original evidence");
		await sql("UPDATE memories SET compartment_id=1 WHERE id='scoped'");
		await pass("writer", "default", 1);
		await pass("peer", "default", 1);
		await pass("public");
		await client.close();
		const db = createMigrationDb(join(root, "memory", "memories.db"));
		try {
			withContentPassWrites(db, "writer", () =>
				db.prepare("UPDATE memories SET content='Changed evidence' WHERE id='scoped'").run(),
			);
		} finally {
			db.close();
		}
		client = createDbOwnerClient({ dbPath: join(root, "memory", "memories.db") });
		await client.initialize(root);
		const entries = [
			{ entryId: "scoped", text: "Changed", support: [{ source_ref: "memory:scoped", quote: "Changed evidence" }] },
		];
		expect(await submitEntries("writer", entries)).toMatchObject({ ok: true });
		expect(await submitEntries("peer", entries)).toMatchObject({ ok: false, code: "STALE_HEAD" });
		expect(
			await submitEntries("public", [
				{
					entryId: "meeting",
					text: "Tuesday",
					support: [{ source_ref: "memory:meeting", quote: "Meeting is Tuesday." }],
				},
			]),
		).toMatchObject({ ok: true });
	});

	it("publishes once, withholds corrected text across restart, and regenerates on a later pass", async () => {
		expect(await commit("first")).toMatchObject({ ok: true, revision: 1 });
		const oldFile = readFileSync(join(root, "MEMORY.md"), "utf8");
		expect(oldFile).toContain("signet-generated-memory");
		expect(
			await head({
				readScope: localAllReadScope({ kind: "own", agentId: "default" }),
				action: "inspect",
				agentId: "default",
				content: oldFile,
			}),
		).toMatchObject({
			status: "current",
			content: "- Meeting is Tuesday.",
		});
		await sql("UPDATE memories SET content='Meeting is Thursday.' WHERE id='meeting'");
		expect(await snapshot()).toMatchObject({ status: "stale", revision: 2, entries: [] });
		expect(
			await head({
				readScope: localAllReadScope({ kind: "own", agentId: "default" }),
				action: "inspect",
				agentId: "default",
				content: oldFile,
			}),
		).toMatchObject({
			status: "stale",
			content: null,
		});
		await client.close();
		client = createDbOwnerClient({ dbPath: join(root, "memory", "memories.db") });
		await client.initialize(root);
		expect(await snapshot()).toMatchObject({ status: "stale", revision: 2 });
		expect(await commit("regenerate", "Meeting is Thursday.", "default")).toMatchObject({
			ok: true,
			revision: 3,
		});
		expect(readFileSync(join(root, "MEMORY.md"), "utf8")).toContain("Thursday");
		expect(await snapshot()).toMatchObject({
			content: "- Meeting is Thursday.",
			entries: [expect.objectContaining({ entry_id: "meeting" })],
		});
		expect(
			await ownerReadOne(client, "SELECT content FROM memory_head_revisions WHERE revision=1", [], options),
		).toEqual({ content: "- Meeting is Tuesday." });
	});

	it("fences a commit even when stale work reads a new base after correction", async () => {
		await pass("queued");
		await sql("UPDATE memories SET content='Meeting is Thursday.' WHERE id='meeting'");
		await snapshot();
		const common = {
			passId: "queued",
			agentId: "default",
		};
		expect(
			await head({
				action: "commit",
				input: {
					...common,
					entries: [
						{ entryId: "meeting", text: "Tuesday", support: [{ source_ref: "memory:meeting", quote: "Tuesday" }] },
					],
				},
			}),
		).toMatchObject({ ok: false, code: "STALE_HEAD" });
		expect(existsSync(join(root, "MEMORY.md"))).toBe(false);
	});

	it("preserves authored files and records structured provenance", async () => {
		const authored = "# My memory\nKeep this wording.";
		writeFileSync(join(root, "MEMORY.md"), authored);
		expect(writeMemoryHead("Unversioned generated text")).toMatchObject({ ok: false, code: "invalid" });
		expect(await commit("authored", "Meeting is Tuesday.", "default")).toMatchObject({
			ok: false,
			code: "PUBLICATION_PENDING",
			revision: 1,
		});
		expect(await snapshot()).toMatchObject({ status: "current" });
		expect(readFileSync(join(root, "MEMORY.md"), "utf8")).toBe(authored);
		expect(
			await head({
				readScope: localAllReadScope({ kind: "own", agentId: "default" }),
				action: "inspect",
				agentId: "default",
				content: authored,
			}),
		).toMatchObject({
			generated: false,
			status: "authored",
			content: authored,
		});
		expect(
			await ownerReadOne(
				client,
				"SELECT operation, provenance_json FROM memory_head_revision_entries WHERE revision=1",
				[],
				options,
			),
		).toEqual({ operation: "add", provenance_json: '[{"source_ref":"memory:meeting","quote":"Meeting is Tuesday."}]' });
	});

	const label = async (compartment: number) => {
		await sql(
			"INSERT OR IGNORE INTO classifications (id, name, created_at, updated_at) VALUES ('cls_hr', 'HR', datetime('now'), datetime('now'))",
		);
		await sql("INSERT OR IGNORE INTO compartments (id, key, created_at) VALUES (?, 'cls_hr', datetime('now'))", [
			compartment,
		]);
		await sql("INSERT OR IGNORE INTO compartment_members (compartment_id, classification_id) VALUES (?, 'cls_hr')", [
			compartment,
		]);
	};
	const outside = { reach: { kind: "own", agentId: "default" }, compartments: [], projects: null } as const;

	it("formats a restricted reader's generated head from readable entries only", async () => {
		await memory("salary", "Salary bands are HRSECRET.");
		await pass("labelled");
		await snapshot();
		expect(
			await head({
				action: "commit",
				input: {
					passId: "labelled",
					agentId: "default",
					entries: [
						{
							entryId: "meeting",
							text: "Meeting is Tuesday.",
							support: [{ source_ref: "memory:meeting", quote: "Meeting is Tuesday." }],
						},
						{
							entryId: "salary",
							text: "Salary bands are HRSECRET.",
							support: [{ source_ref: "memory:salary", quote: "Salary bands are HRSECRET." }],
						},
					],
				},
			}),
		).toMatchObject({ ok: true });
		await label(7);
		await sql("UPDATE memory_head_entries SET compartment_id=7 WHERE entry_id='salary'");
		await sql("UPDATE memory_head_revision_entries SET compartment_id=7 WHERE entry_id='salary'");
		const file = readFileSync(join(root, "MEMORY.md"), "utf8");
		expect(file).toContain("HRSECRET");
		expect(
			await head({
				action: "inspect",
				agentId: "default",
				content: `${file}\nHRSECRET edited projection`,
				readScope: outside,
			}),
		).toMatchObject({ content: "- Meeting is Tuesday." });
		expect(await head({ action: "inspect", agentId: "default", content: file, readScope: outside })).toEqual({
			generated: true,
			status: "current",
			content: "- Meeting is Tuesday.",
		});
		expect(
			await client.submit<{ sources: string }>(
				{
					kind: "query",
					statement: {
						sql: "SELECT group_concat(source_id) sources FROM temp.signet_head_dependencies WHERE kind='memory' AND source_id NOT LIKE '%:%'",
						params: [],
						result: "get",
					},
				},
				options,
			).result,
		).toEqual({ sources: "meeting" });
		expect(
			await head({
				action: "inspect",
				agentId: "default",
				content: file,
				readScope: { ...outside, compartments: [7] },
			}),
		).toMatchObject({ content: "- Meeting is Tuesday.\n- Salary bands are HRSECRET." });
		await sql("UPDATE memory_head_entries SET canonical_text='Corrected HRSECRET salary.' WHERE entry_id='salary'");
		expect(
			await client.submit<{ n: number }>(
				{
					kind: "query",
					statement: { sql: "SELECT count(*) n FROM temp.signet_head_scopes", params: [], result: "get" },
				},
				options,
			).result,
		).toEqual({ n: 1 });
		expect(await head({ action: "inspect", agentId: "default", content: file, readScope: outside })).toMatchObject({
			content: "- Meeting is Tuesday.",
		});
		expect(
			await head({
				action: "inspect",
				agentId: "default",
				content: file,
				readScope: { ...outside, compartments: [7] },
			}),
		).toMatchObject({ content: "- Meeting is Tuesday.\n- Corrected HRSECRET salary." });
		await sql("UPDATE memory_head_entries SET canonical_text='Salary bands are HRSECRET.' WHERE entry_id='salary'");
		expect(
			await head({
				action: "inspect",
				agentId: "default",
				content: file,
				readScope: { reach: { kind: "shared", agentId: "default" }, compartments: "all", projects: null },
			}),
		).toMatchObject({ content: "- Meeting is Tuesday.\n- Salary bands are HRSECRET." });
		expect(
			await head({
				action: "inspect",
				agentId: "default",
				content: file,
				readScope: { ...outside, compartments: [7], projects: ["atlas"] },
			}),
		).toMatchObject({ content: "" });
		expect(
			await head({
				action: "inspect",
				agentId: "default",
				content: file,
				readScope: { reach: { kind: "own", agentId: "other" }, compartments: "all", projects: null },
			}),
		).toMatchObject({ content: "" });
	});

	it("evicts scoped head dependencies before revoke, reclassify and delete acknowledge", async () => {
		await label(7);
		await sql("INSERT INTO classification_audience VALUES('cls_hr','user','reader')");
		expect(await commit("cache-fences")).toMatchObject({ ok: true });
		const read = () => head({ action: "inspect", agentId: "default", content: "", readScope: outside });
		const dependencies = () =>
			client.submit<{ n: number }>(
				{
					kind: "query",
					statement: {
						sql: "SELECT count(DISTINCT kind) n FROM temp.signet_head_dependencies",
						params: [],
						result: "get",
					},
				},
				options,
			).result;
		const expected = { generated: true, status: "current", content: "- Meeting is Tuesday." };
		expect(await read()).toEqual(expected);
		expect(await read()).toEqual(expected);
		expect(await dependencies()).toEqual({ n: 2 });
		await sql("UPDATE memory_md_heads SET updated_at=datetime('now') WHERE agent_id='default'");
		expect(await dependencies()).toEqual({ n: 2 });
		await sql("UPDATE memories SET last_accessed=datetime('now'),access_count=access_count+1 WHERE id='meeting'");
		expect(await dependencies()).toEqual({ n: 2 });
		expect(await read()).toEqual(expected);
		await sql("DELETE FROM classification_audience WHERE principal_id='reader'");
		expect(await dependencies()).toEqual({ n: 0 });
		expect(await read()).toEqual(expected);
		await sql("UPDATE memories SET compartment_id=7 WHERE id='meeting'");
		expect(await dependencies()).toEqual({ n: 0 });
		expect(await read()).toMatchObject({ status: "stale", content: null });
		await sql("UPDATE memories SET compartment_id=NULL WHERE id='meeting'");
		expect(await read()).toEqual(expected);
		await sql("UPDATE memories SET is_deleted=1 WHERE id='meeting'");
		expect(await dependencies()).toEqual({ n: 0 });
		expect(await read()).toMatchObject({ status: "stale", content: null });
	});

	it("refreshes a cached missing citation only when its evidence becomes readable", async () => {
		await label(7);
		expect(await commit("cache-missing")).toMatchObject({ ok: true });
		await sql("UPDATE memory_head_revision_entries SET provenance_json=? WHERE entry_id='meeting'", [
			JSON.stringify([{ source_ref: "memory:missing", quote: "Meeting is Tuesday." }]),
		]);
		const read = () => head({ action: "inspect", agentId: "default", content: "", readScope: outside });
		expect(await read()).toMatchObject({ status: "stale", content: null });
		expect(await read()).toMatchObject({ status: "stale", content: null });
		await sql(
			"INSERT INTO memories(id,content,agent_id,memory_kind,type,visibility,compartment_id,created_at,updated_at) VALUES('memory:missing','Meeting is Tuesday.','default','episodic','fact','private',7,datetime('now'),datetime('now'))",
		);
		expect(
			await client.submit<{ n: number }>(
				{
					kind: "query",
					statement: { sql: "SELECT count(*) n FROM temp.signet_head_scopes", params: [], result: "get" },
				},
				options,
			).result,
		).toEqual({ n: 1 });
		expect(await read()).toMatchObject({ status: "stale", content: null });
		await memory("missing", "Meeting is Tuesday.");
		expect(
			await client.submit<{ n: number }>(
				{
					kind: "query",
					statement: { sql: "SELECT count(*) n FROM temp.signet_head_scopes", params: [], result: "get" },
				},
				options,
			).result,
		).toEqual({ n: 0 });
		expect(await read()).toEqual({ generated: true, status: "current", content: "- Meeting is Tuesday." });
	});

	it("shares only equivalent reader fences and separates active classification audiences", async () => {
		await label(7);
		expect(await commit("cache-audiences")).toMatchObject({ ok: true });
		const read = (userId: string) =>
			head({ action: "inspect", agentId: "default", content: "", readScope: { ...outside, inFlightUserId: userId } });
		const slots = () =>
			client.submit<{ n: number }>(
				{
					kind: "query",
					statement: { sql: "SELECT count(*) n FROM temp.signet_head_scopes", params: [], result: "get" },
				},
				options,
			).result;
		const visible = { generated: true, status: "current", content: "- Meeting is Tuesday." };
		expect(await read("alice")).toEqual(visible);
		expect(await read("bob")).toEqual(visible);
		expect(await slots()).toEqual({ n: 1 });
		await sql("INSERT INTO classification_audience VALUES('cls_hr','user','alice')");
		await sql(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('head-job','classify','running',?,datetime('now'))",
			[JSON.stringify({ id: "cls_hr", target: { kind: "memory", id: "meeting", agentId: "default" } })],
		);
		expect(await read("alice")).toEqual(visible);
		const malformed = await read("").then(
			() => null,
			(error: unknown) => error,
		);
		expect(await read("bob")).toMatchObject({ status: "stale", content: null });
		expect(malformed instanceof Error ? malformed.message : null).toBe("In-flight reader identity required");
		expect(await slots()).toEqual({ n: 2 });
		await sql("DELETE FROM classification_audience WHERE principal_id='alice'");
		expect(await slots()).toEqual({ n: 0 });
		expect(await read("alice")).toMatchObject({ status: "stale", content: null });
		expect(await read("bob")).toMatchObject({ status: "stale", content: null });
		expect(await slots()).toEqual({ n: 1 });
		await sql("UPDATE org_jobs SET progress_json='{}' WHERE id='head-job'");
		expect(await slots()).toEqual({ n: 1 });
		await sql("UPDATE org_jobs SET status='complete' WHERE id='head-job'");
		expect(await read("bob")).toEqual(visible);
	});

	it("rejects absent agent identities before looking up cached heads", async () => {
		expect(await commit("cache-agent-admission")).toMatchObject({ ok: true });
		const request = { action: "inspect" as const, agentId: "default", content: "", readScope: outside };
		expect(await head(request)).toMatchObject({ content: "- Meeting is Tuesday." });
		Reflect.deleteProperty(request, "agentId");
		await expect(head(request)).rejects.toThrow("Invalid memory head agentId");
	});

	it("withholds authored head evidence from readers outside the agent label", async () => {
		const authored = "# My memory\nHRSECRET authored note.";
		await label(9);
		await sql(
			"INSERT INTO classification_assignments (target_kind, target_id, agent_id, classification_id, applied_by, applied_at) VALUES ('agent', 'default', 'default', 'cls_hr', 'test', datetime('now'))",
		);
		expect(await head({ action: "inspect", agentId: "default", content: authored, readScope: outside })).toMatchObject({
			status: "authored",
			content: null,
		});
		expect(
			await head({
				action: "inspect",
				agentId: "default",
				content: authored,
				readScope: { ...outside, compartments: [9] },
			}),
		).toMatchObject({ status: "authored", content: authored });
		expect(
			await head({
				action: "inspect",
				agentId: "default",
				content: authored,
				readScope: { ...outside, compartments: [9], projects: ["atlas"] },
			}),
		).toMatchObject({ content: null });
		expect(
			await head({
				readScope: localAllReadScope({ kind: "own", agentId: "default" }),
				action: "inspect",
				agentId: "default",
				content: authored,
			}),
		).toMatchObject({
			content: authored,
		});
	});

	it("rejects retired owner requests without changing the head", async () => {
		await pass("retired");
		await expect(
			head(
				JSON.parse(
					JSON.stringify({
						action: "curate",
						input: {
							passId: "retired",
							agentId: "default",
							content: "Meeting is Tuesday.",
							entries: [
								{
									id: "meeting",
									text: "Meeting is Tuesday.",
									operation: "added",
									sourceRefs: ["memory:meeting"],
									supportingQuotes: ["Meeting is Tuesday."],
								},
							],
						},
					}),
				),
			),
		).rejects.toThrow("Unsupported memory head action");
		expect(await snapshot()).toMatchObject({ revision: 0, status: "stale" });
		expect(existsSync(join(root, "MEMORY.md"))).toBe(false);
	});

	it("preserves historical freeform audits when structured publication replaces the head", async () => {
		await pass("historical");
		await sql(
			"INSERT INTO memory_head_revisions (id, agent_id, revision, content, content_hash, rendered_token_count, base_revision, base_hash, pass_id, entry_id, entry_text, operation, source_refs_json, supporting_quotes_json, created_at) VALUES ('old-audit', 'default', 1, 'Meeting is Tuesday.', 'old-hash', 5, 0, '', 'historical', 'meeting', 'Meeting is Tuesday.', 'deferred', '[\"memory:meeting\"]', '[\"Meeting is Tuesday.\"]', datetime('now'))",
		);
		await sql(
			"UPDATE memory_md_heads SET revision=1, content='Meeting is Tuesday.', content_hash='old-hash', revision_id='old-audit', is_current=0 WHERE agent_id='default'",
		);
		const before = await ownerReadOne(client, "SELECT * FROM memory_head_revisions WHERE id='old-audit'", [], options);
		expect(await commit("new-format")).toMatchObject({ ok: true, revision: 2 });
		expect(await ownerReadOne(client, "SELECT * FROM memory_head_revisions WHERE id='old-audit'", [], options)).toEqual(
			{ ...before, is_current: 0 },
		);
		expect(await snapshot()).toMatchObject({ status: "current", content: "- Meeting is Tuesday." });
	});

	it("does not invalidate on ingestion or unrelated private changes, but deletion fences pending work", async () => {
		expect(await commit("first")).toMatchObject({ ok: true, revision: 1 });
		await memory("other", "Private note", "other");
		await sql("UPDATE memories SET content='Changed private note' WHERE id='other'");
		await memory("new", "New evidence");
		expect(await snapshot()).toMatchObject({ status: "current", revision: 1 });
		await pass("queued");
		await sql("DELETE FROM memories WHERE id='meeting'");
		expect(await snapshot()).toMatchObject({ status: "stale", revision: 2 });
		expect(await commit("missing")).toMatchObject({ ok: false, code: "INVALID_PROVENANCE" });
	});

	it("clears the head and its projection once no committed entry keeps its evidence", async () => {
		expect(await commit("first")).toMatchObject({ ok: true, revision: 1 });
		expect(readFileSync(join(root, "MEMORY.md"), "utf8")).toContain("Tuesday");
		await sql("DELETE FROM memories WHERE id='meeting'");
		await pass("clear");

		const result = await head({ action: "commit", input: { passId: "clear", agentId: "default", entries: [] } });

		expect(result).toMatchObject({ ok: true, code: "COMMITTED" });
		expect(await snapshot()).toMatchObject({ status: "current", content: "" });
		expect(readFileSync(join(root, "MEMORY.md"), "utf8")).not.toContain("Tuesday");
	});

	it("rolls back database changes and leaves the projection intact when audit insertion fails", async () => {
		expect(await commit("first")).toMatchObject({ ok: true });
		const previous = readFileSync(join(root, "MEMORY.md"), "utf8");
		await sql("UPDATE memories SET content='Meeting is Thursday.' WHERE id='meeting'");
		await sql(
			"CREATE TRIGGER fail_head_audit BEFORE INSERT ON memory_head_revision_entries BEGIN SELECT RAISE(ABORT, 'audit rejected'); END",
		);
		await expect(commit("failed", "Meeting is Thursday.")).rejects.toThrow("audit rejected");
		await sql("DROP TRIGGER fail_head_audit");
		await sql(
			"CREATE TRIGGER fail_head_citation BEFORE INSERT ON evidence_citations WHEN NEW.derived_kind='head_revision' BEGIN SELECT RAISE(ABORT, 'citation rejected'); END",
		);
		await expect(commit("failed-citation", "Meeting is Thursday.")).rejects.toThrow("citation rejected");
		expect(
			await ownerReadOne(
				client,
				"SELECT COUNT(*) AS n FROM evidence_citations WHERE derived_kind='head_revision'",
				[],
				options,
			),
		).toEqual({ n: 2 });
		expect(readFileSync(join(root, "MEMORY.md"), "utf8")).toBe(previous);
		expect(await snapshot()).toMatchObject({ status: "stale", revision: 2 });
		expect(await ownerReadOne(client, "SELECT COUNT(*) AS count FROM memory_head_revisions", [], options)).toEqual({
			count: 1,
		});
	});

	it("keeps structured entry removal and evidence audit in the same publication", async () => {
		expect(await commit("first")).toMatchObject({ ok: true });
		await pass("replace-entry");
		await snapshot();
		expect(
			await head({
				action: "commit",
				input: {
					agentId: "default",
					passId: "replace-entry",
					entries: [
						{
							entryId: "new-entry",
							text: "Tuesday meeting",
							support: [{ source_ref: "memory:meeting", quote: "Meeting is Tuesday." }],
						},
					],
				},
			}),
		).toMatchObject({ ok: true });
		expect(
			await ownerReadOne(client, "SELECT status FROM memory_head_entries WHERE entry_id='meeting'", [], options),
		).toEqual({ status: "removed" });
		expect(
			await ownerReadOne(
				client,
				"SELECT operation FROM memory_head_revision_entries WHERE entry_id='meeting' AND revision=2",
				[],
				options,
			),
		).toEqual({ operation: "remove" });
	});

	it("replaces a generated file whose revision this database never recorded", async () => {
		const target = join(root, "MEMORY.md");
		writeFileSync(
			target,
			"<!-- signet-generated-memory agent=default revision=97; inspect only, use Signet for current context -->\n\n- Old head.\n",
		);
		expect(await commit("unrecorded")).toMatchObject({ ok: true, code: "COMMITTED", revision: 1 });
		expect(readFileSync(target, "utf8")).toContain("- Meeting is Tuesday.");
	});

	it("preserves a file carrying another agent's projection marker", async () => {
		expect(await commit("default-projection")).toMatchObject({ code: "COMMITTED" });
		const copied = readFileSync(join(root, "MEMORY.md"));
		const directory = join(root, "agents", "neighbor");
		mkdirSync(directory, { recursive: true });
		const target = join(directory, "MEMORY.md");
		writeFileSync(target, copied);
		await memory("neighbor-projection", "Neighbor evidence.", "neighbor");
		await pass("neighbor-projection", "neighbor");
		expect(
			await head({
				action: "commit",
				input: {
					agentId: "neighbor",
					passId: "neighbor-projection",
					entries: [
						{
							entryId: "neighbor",
							text: "Neighbor evidence.",
							support: [{ source_ref: "memory:neighbor-projection", quote: "Neighbor evidence." }],
						},
					],
				},
			}),
		).toMatchObject({ code: "PUBLICATION_PENDING", revision: 1 });
		expect(readFileSync(target)).toEqual(copied);
	});

	it("recovers a pending projection without generation and preserves edits to a generated file", async () => {
		const target = join(root, "MEMORY.md");
		mkdirSync(target);
		expect(await commit("pending")).toMatchObject({ ok: false, code: "PUBLICATION_PENDING" });
		rmSync(target, { recursive: true });
		expect(await snapshot()).toMatchObject({ status: "current", revision: 1, publication: "pending" });
		expect(existsSync(target)).toBe(false);
		expect(await head({ action: "publish", agentId: "default" })).toMatchObject({ ok: true, publication: "completed" });
		const generated = readFileSync(target, "utf8");
		const edited = generated.replace("Meeting is Tuesday.", "My own wording.");
		writeFileSync(target, edited);
		await snapshot();
		expect(readFileSync(target, "utf8")).toBe(edited);
		expect(
			await head({
				readScope: localAllReadScope({ kind: "own", agentId: "default" }),
				action: "inspect",
				agentId: "default",
				content: edited,
			}),
		).toMatchObject({
			generated: false,
			status: "authored",
			content: edited,
		});
		expect(await ownerReadOne(client, "SELECT COUNT(*) AS count FROM memory_head_revisions", [], options)).toEqual({
			count: 1,
		});
	});

	it("cannot publish open transcripts and fences a completed transcript if it is reopened", async () => {
		await sql(
			"INSERT INTO session_transcripts (session_key, content, agent_id, created_at, updated_at) VALUES ('head-session', 'Meeting is Tuesday.', 'default', datetime('now'), datetime('now'))",
		);
		async function fromTranscript(passId: string) {
			await pass(passId);
			await snapshot();
			return head({
				action: "commit",
				input: {
					agentId: "default",
					passId,
					entries: [
						{
							entryId: "meeting",
							text: "Tuesday meeting",
							support: [{ source_ref: "transcript:head-session", quote: "Meeting is Tuesday." }],
						},
					],
				},
			});
		}
		expect(await fromTranscript("open")).toMatchObject({ ok: false, code: "INVALID_PROVENANCE" });
		await sql("UPDATE session_transcripts SET completed_at=datetime('now') WHERE session_key='head-session'");
		expect(await fromTranscript("closed")).toMatchObject({ ok: true });
		await sql("UPDATE session_transcripts SET completed_at=NULL WHERE session_key='head-session'");
		expect(await snapshot()).toMatchObject({ status: "stale", revision: 2 });
	});

	it("denies read and commit when the running pass belongs to another agent", async () => {
		await pass("owned");
		const target = { action: "read", agentId: "other", passId: "owned" } as const;
		await expect(head(target)).rejects.toThrow("agent_not_permitted");
		await expect(head({ action: "commit", input: { agentId: "other", passId: "owned", entries: [] } })).rejects.toThrow(
			"agent_not_permitted",
		);
		expect(await snapshot("other")).toMatchObject({ revision: 0, content: null, status: "stale" });
		expect(
			await submitEntries("owned", [
				{ entryId: "meeting", text: "Tuesday", support: [{ source_ref: "memory:meeting", quote: "Tuesday" }] },
			]),
		).toMatchObject({ ok: true, code: "COMMITTED", revision: 1 });
		expect(await head({ ...target, agentId: "default" })).toMatchObject({
			revision: 1,
			status: "current",
			content: "- Tuesday",
		});
	});

	it("rejects oversized, cross-scope and obsolete evidence before publishing", async () => {
		expect(await commit("oversized", "alpha beta gamma ".repeat(1500))).toMatchObject({ ok: false });
		expect(await commit("foreign", "Meeting is Tuesday.", "other")).toMatchObject({
			ok: false,
			code: "INVALID_PROVENANCE",
		});
		await sql("UPDATE memories SET stale_at=datetime('now') WHERE id='meeting'");
		expect(await commit("obsolete")).toMatchObject({ ok: false, code: "INVALID_PROVENANCE" });
		expect(existsSync(join(root, "MEMORY.md"))).toBe(false);
		await client.close();
		await expect(Promise.resolve().then(() => snapshot())).rejects.toThrow();
	});
});
