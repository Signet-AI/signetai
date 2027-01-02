import { executeClassification } from "../../memory/classifications/test-support/native-classification.test";
import {
	fixtureVectorStep,
	openVectorFixtureConnection,
} from "../../embeddings/vectors/test-support/vector-fixture.test";
import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifiedDestinationDenied, compartmentFor, withWritePrincipal } from "@signet/core";
import { findSqliteVecExtension } from "../../../../core/binding/test/sqlite-vec";
import { type ReadScope, scopeReader } from "../scope/read-scope";
import type { RecallItem } from "@signet/core-binding";
import * as dbAccessor from "../../db/owner/accessor";
import * as ownerRuntime from "../../db/owner/runtime";
import { createPromptContext } from "../../../../core/src/prompt-context";
import { localTestReadScope } from "../scope/test-support/local-read-scope";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { memberPrincipal, readerScope } from "../../../test-support/reader-scope";
import { recordMemorySearchTelemetry } from "../../telemetry/search/memory-search";
import { buildPromptRecallInject, promptRecallBudget } from "../../http/hooks/hooks";
import * as dedupe from "./session-recall-dedupe";

let dir = "";
let prevSignetPath: string | undefined;

type Optional<T> = T extends { readonly readScope: ReadScope }
	? Omit<T, "readScope"> & { readonly readScope?: ReadScope }
	: never;
function scoped<T extends { readonly agentId?: string | null; readonly readScope?: ReadScope }>(
	opts: T,
): T & { readonly readScope: ReadScope } {
	return { ...opts, readScope: opts.readScope ?? localTestReadScope(opts.agentId ?? "default") };
}
function applyRecallDedupeAsync<T extends RecallItem>(opts: Optional<dedupe.ApplyRecallDedupeOptions<T>>) {
	return dedupe.applyRecallDedupeAsync(scoped(opts));
}
function claimRecallItemsAsync<T extends RecallItem>(opts: Optional<dedupe.ClaimRecallItemsOptions<T>>) {
	return dedupe.claimRecallItemsAsync(scoped(opts));
}
function advanceEpoch(input: Omit<Parameters<typeof dedupe.advanceRecallContextEpochAsync>[0], "principal">) {
	return dedupe.advanceRecallContextEpochAsync({ ...input, principal: { kind: "local" } });
}

async function ledgerCount(): Promise<unknown> {
	return accessor.withReadDbAsync((db) => db.prepare("SELECT COUNT(*) AS n FROM session_recall_events").get()?.n);
}

import { compartmentForWrite } from "../../../../core/src/compartment-shards";
let accessor: ReturnType<typeof dbAccessor.getDbAccessor>;

beforeEach(async () => {
	await dbAccessor.closeDbAccessor();
	dir = mkdtempSync(join(tmpdir(), "signet-recall-dedupe-"));
	mkdirSync(join(dir, "memory"), { recursive: true });
	writeFileSync(join(dir, "agent.yaml"), "name: RecallDedupeTest\n");
	prevSignetPath = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	await initDbAccessor(join(dir, "memory", "memories.db"));
	accessor = dbAccessor.getDbAccessor();
	await accessor.withWriteTxAsync((db) => {
		for (const id of ["mem-1", "mem-2", "mem-duplicate"])
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES(?,?,'agent-a','now','now')",
			).run(id, id);
	});
});

afterEach(async () => {
	await dbAccessor.closeDbAccessor();
	if (prevSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = prevSignetPath;
	rmSync(dir, { recursive: true, force: true });
});

describe("session recall dedupe", () => {
	it("suppresses repeated rows within one session agent epoch", async () => {
		const first = await claimRecallItemsAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1", score: 0.9, source: "hybrid" }],
		});
		expect(first.items.map((item) => item.id)).toEqual(["mem-1"]);
		expect(first.meta.contextEpoch).toBe(0);

		const second = await claimRecallItemsAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [
				{ id: "mem-1", score: 0.9, source: "hybrid" },
				{ id: "mem-2", score: 0.8, source: "hybrid" },
			],
		});
		expect(second.items.map((item) => item.id)).toEqual(["mem-2"]);
		expect(second.meta.suppressed).toBe(1);
	});

	it("marks already recalled rows when includeRecalled is true", async () => {
		await claimRecallItemsAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1", score: 0.9, source: "hybrid" }],
		});

		const result = await applyRecallDedupeAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			claim: true,
			includeRecalled: true,
			items: [
				{ id: "mem-1", score: 0.9, source: "hybrid" },
				{ id: "mem-2", score: 0.8, source: "hybrid" },
			],
			markRepeated: (item) => ({ ...item, already_recalled: true }),
		});

		expect(result.items).toEqual([
			{ id: "mem-1", score: 0.9, source: "hybrid", already_recalled: true },
			{ id: "mem-2", score: 0.8, source: "hybrid" },
		]);
		expect(result.meta.repeatedReturned).toBe(1);
	});

	it("deduplicates duplicate identities within one batch", async () => {
		const items = [{ id: "mem-duplicate" }, { id: "mem-duplicate" }];
		const included = await applyRecallDedupeAsync({
			sessionKey: "sess-include-duplicate",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			claim: true,
			includeRecalled: true,
			items,
		});
		const filtered = await applyRecallDedupeAsync({
			sessionKey: "sess-filter-duplicate",
			agentId: "agent-a",
			surface: "test",
			mode: "automatic",
			claim: false,
			items,
		});

		expect(included.items).toEqual([{ id: "mem-duplicate" }]);
		expect(included.meta.repeatedReturned).toBe(0);
		expect(filtered.items).toEqual([{ id: "mem-duplicate" }]);
		expect(filtered.meta.suppressed).toBe(1);
	});

	it("derives an omitted agent identity from an encoded session key", async () => {
		const sessionKey = "agent:agent-a:session-1";
		const first = await claimRecallItemsAsync({
			sessionKey,
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1" }],
		});
		const defaultAgent = await claimRecallItemsAsync({
			sessionKey,
			agentId: "default",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1" }],
		});
		const second = await claimRecallItemsAsync({
			sessionKey,
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1" }],
		});

		expect(first.items).toHaveLength(1);
		expect(defaultAgent.items).toHaveLength(1);
		expect(second.items).toHaveLength(0);
	});

	it("advances compaction epochs and isolates agents", async () => {
		await claimRecallItemsAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1", score: 0.9, source: "hybrid" }],
		});

		const peer = await claimRecallItemsAsync({
			sessionKey: "sess-1",
			agentId: "agent-b",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1", score: 0.9, source: "hybrid" }],
		});
		expect(peer.items).toHaveLength(1);

		const epoch = await advanceEpoch({
			sessionKey: "sess-1",
			agentId: "agent-a",
			reason: "compaction-complete",
			sourceRef: "summary-1",
		});
		expect(epoch).toEqual({ advanced: true, contextEpoch: 1 });
		const redelivered = await claimRecallItemsAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1", score: 0.9, source: "hybrid" }],
		});
		expect(redelivered.items).toHaveLength(1);
	});

	it("leaves sessionless recall unchanged", async () => {
		const first = await claimRecallItemsAsync({
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1", score: 0.9, source: "hybrid" }],
		});
		const second = await claimRecallItemsAsync({
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1", score: 0.9, source: "hybrid" }],
		});

		expect(first.meta.enabled).toBe(false);
		expect(second.items.map((item) => item.id)).toEqual(["mem-1"]);
	});

	it("can filter already recalled rows without claiming unreturned candidates", async () => {
		const result = await applyRecallDedupeAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "automatic",
			claim: false,
			items: [{ id: "mem-1", score: 0.9, source: "hybrid" }],
		});
		expect(result.items).toHaveLength(1);
		expect(await ledgerCount()).toBe(0);
	});

	it("reports when dedupe fails open", async () => {
		const owner = spyOn(ownerRuntime, "getDbOwner").mockRejectedValue(new Error("ledger unavailable"));
		const result = await claimRecallItemsAsync({
			sessionKey: "sess-failure",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-1" }],
		});

		expect(result.items).toEqual([{ id: "mem-1" }]);
		expect(result.meta).toMatchObject({ enabled: false, failedOpen: true });
		expect(await advanceEpoch({ sessionKey: "sess-failure", agentId: "agent-a", reason: "test" })).toEqual({
			advanced: false,
			failedOpen: true,
		});
		owner.mockRestore();
	});

	it("copies the returned memory label and citation into the recall event", async () => {
		await accessor.withWriteTxAsync((db) => {
			db.exec(
				"INSERT INTO classifications(id,name) VALUES('cls_hr','HR'); INSERT INTO classification_assignments VALUES('memory','mem-1','agent-a','cls_hr','alice','now')",
			);
			db.prepare("UPDATE memories SET compartment_id=? WHERE id='mem-1'").run(
				compartmentForWrite(db, { agentId: "agent-a", memoryId: "mem-1" }),
			);
		});
		await applyRecallDedupeAsync({
			sessionKey: "s",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			claim: true,
			items: [{ id: "mem-1" }],
		});
		expect(
			await accessor.withReadDbAsync((db) => db.prepare("SELECT compartment_id FROM session_recall_events").get()),
		).toEqual({ compartment_id: expect.any(Number) });
		expect(
			await accessor.withReadDbAsync((db) =>
				db
					.prepare("SELECT derived_id,evidence_kind,evidence_id FROM evidence_citations WHERE derived_kind='telemetry'")
					.all(),
			),
		).toEqual([{ derived_id: '["s",0,"memory","mem-1"]', evidence_kind: "memory", evidence_id: "mem-1" }]);
	});

	it.each(["classified-session", "classified-session\0codex"])(
		"inherits the classified session label for ledger key %s",
		async (sessionKey) => {
			await accessor.withWriteTxAsync((db) =>
				db.exec(
					"INSERT INTO classifications(id,name) VALUES('cls_session','Session'); INSERT INTO classification_assignments VALUES('session','classified-session','agent-a','cls_session','alice','now')",
				),
			);
			await applyRecallDedupeAsync({
				sessionKey,
				agentId: "agent-a",
				surface: "test",
				mode: "direct",
				claim: true,
				items: [{ id: "mem-1" }],
			});
			expect(
				await accessor.withReadDbAsync((db) =>
					db.prepare("SELECT session_key,compartment_id FROM session_recall_events").get(),
				),
			).toEqual({ session_key: sessionKey, compartment_id: expect.any(Number) });
			expect(
				await accessor.withReadDbAsync((db) =>
					db.prepare("SELECT compartment_id FROM memories WHERE id='mem-1'").get(),
				),
			).toEqual({ compartment_id: null });
		},
	);

	it("keeps the async path aligned with batch dedupe", async () => {
		const result = await applyRecallDedupeAsync({
			sessionKey: "sess-async-duplicate",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			claim: true,
			includeRecalled: true,
			items: [{ id: "mem-1" }, { id: "mem-1" }],
		});

		expect(result.items).toEqual([{ id: "mem-1" }]);
		expect(result.meta.failedOpen).toBeUndefined();
	});
});

describe("session recall claims", () => {
	const items = [{ id: "mem-1" }, { id: "mem-2" }];
	const claim = (sessionKey: string) =>
		claimRecallItemsAsync({ sessionKey, agentId: "agent-a", surface: "test", mode: "direct", items });

	it("delivers each item to one of several concurrent claims", async () => {
		const claims = await Promise.all(Array.from({ length: 6 }, () => claim("sess-race")));
		expect(claims.flatMap((result) => result.items.map((item) => item.id)).sort()).toEqual(["mem-1", "mem-2"]);
		expect(claims.map((result) => result.meta.suppressed).sort()).toEqual([0, 2, 2, 2, 2, 2]);
	});

	it("answers a repeated request id with the first result", async () => {
		const readScope = localTestReadScope("agent-a");
		const reader = scopeReader(readScope);
		const command = {
			op: "recall.claim" as const,
			payload: {
				...dedupe.recallWriteHeader(reader.principal, "agent-a"),
				input: { reader, sessionKey: "sess-replay", items, surface: "test", mode: "direct", includeRecalled: false },
			},
		};
		const owner = await ownerRuntime.getDbOwner();
		const submit = () =>
			owner.submit(
				{ kind: "domain", ownerKind: "recall_claim", command },
				{ operation: "test.claim", lane: "write", deadlineMs: 5_000 },
			).result;
		const first = await submit();
		expect(first).toEqual({ contextEpoch: 0, accepted: [0, 1], repeated: [], suppressed: 0 });
		await advanceEpoch({ sessionKey: "sess-replay", agentId: "agent-a", reason: "test" });
		expect(await submit()).toEqual(first);
		expect(await ledgerCount()).toBe(2);
	});

	it("records nothing when the agent can no longer be written", async () => {
		await accessor.withWriteTxAsync((db) =>
			db.exec("INSERT INTO agents(id,name,created_at,updated_at,archived_at) VALUES('agent-a','A','now','now','now')"),
		);
		expect(await claim("sess-fenced")).toEqual({
			items,
			meta: { enabled: false, suppressed: 0, repeatedReturned: 0, failedOpen: true },
		});
		await expect(advanceEpoch({ sessionKey: "sess-fenced", agentId: "agent-a", reason: "test" })).rejects.toThrow(
			"agent_write_fenced",
		);
		expect(await ledgerCount()).toBe(0);
	});

	it("rolls a claim back when its citation cannot be written", async () => {
		await accessor.withWriteTxAsync((db) =>
			db.exec(
				"CREATE TRIGGER refuse_citation BEFORE INSERT ON evidence_citations WHEN new.evidence_id='mem-2' BEGIN SELECT RAISE(ABORT,'refused'); END",
			),
		);
		expect((await claim("sess-rollback")).meta).toMatchObject({ enabled: false, failedOpen: true });
		expect(await ledgerCount()).toBe(0);
	});

	it("keeps no citation for evidence deleted after delivery", async () => {
		await claim("sess-purge");
		await accessor.withWriteTxAsync((db) => db.exec("DELETE FROM memories WHERE id='mem-1'"));
		const citations = () =>
			accessor.withReadDbAsync((db) =>
				db.prepare("SELECT evidence_id FROM evidence_citations WHERE derived_kind='telemetry'").all(),
			);
		expect(await citations()).toEqual([{ evidence_id: "mem-2" }]);
		await advanceEpoch({ sessionKey: "sess-purge", agentId: "agent-a", reason: "test" });
		expect((await claim("sess-purge")).items).toEqual(items);
		expect(await citations()).toEqual([{ evidence_id: "mem-2" }, { evidence_id: "mem-2" }]);
	});

	async function committedBeforeReply(
		sessionKey: string,
		giveUp: { readonly signal?: AbortSignal; readonly deadlineAt?: number },
		fire: () => void,
	) {
		const owner = await ownerRuntime.getDbOwner();
		const busy = owner.submit(
			{ kind: "sleep", durationMs: 300 },
			{ operation: "test.busy-owner", lane: "write", deadlineMs: 5_000 },
		);
		while (owner.health().activeJobId !== busy.job.id) await Bun.sleep(1);
		const claimed = claimRecallItemsAsync({
			sessionKey,
			agentId: "agent-a",
			surface: "test",
			mode: "automatic",
			items,
			...giveUp,
		});
		while (owner.health().queuedJobs === 0) await Bun.sleep(1);
		await Bun.sleep(20);
		const recorded = () =>
			getSyncDbAccessor().withReadDb(
				(db) => db.prepare("SELECT COUNT(*) AS n FROM session_recall_events WHERE session_key=?").get(sessionKey)?.n,
			);
		const stopAt = performance.now() + 10_000;
		while (recorded() !== items.length) {
			if (performance.now() > stopAt) throw new Error("claim was not committed");
			Bun.sleepSync(2);
		}
		fire();
		await busy.result;
		return claimed;
	}

	it("returns a committed claim when the caller aborts before the reply", async () => {
		const controller = new AbortController();
		const claimed = await committedBeforeReply("sess-abort", { signal: controller.signal }, () => controller.abort());
		expect(claimed.meta.failedOpen).toBeUndefined();
		expect(claimed.items).toEqual(items);
	});

	it("returns a committed claim when the deadline passes before the reply", async () => {
		const timers: { readonly ms: number; readonly fire: () => void }[] = [];
		const schedule = globalThis.setTimeout;
		const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
			fire: () => void,
			ms?: number,
			...args: unknown[]
		) => {
			timers.push({ ms: ms ?? 0, fire });
			return schedule(fire, ms, ...args);
		}) as typeof setTimeout);
		try {
			const claimed = await committedBeforeReply("sess-deadline", { deadlineAt: Date.now() + 9_000 }, () => {
				const due = timers.filter((timer) => timer.ms > 8_000 && timer.ms <= 9_000);
				expect(due).toHaveLength(1);
				for (const timer of due) timer.fire();
			});
			expect(claimed.meta.failedOpen).toBeUndefined();
			expect(claimed.items).toEqual(items);
		} finally {
			spy.mockRestore();
		}
	});

	it("counts the owner queue against the claim deadline", async () => {
		const owner = await ownerRuntime.getDbOwner();
		const lock = new Database(dbAccessor.getDbAccessorPath());
		lock.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
		const busy = owner.submit(
			{ kind: "sleep", durationMs: 300 },
			{ operation: "test.busy-owner", lane: "write", deadlineMs: 5_000 },
		);
		while (owner.health().activeJobId !== busy.job.id) await Bun.sleep(1);
		const deadlineAt = Date.now() + 450;
		const claimed = claimRecallItemsAsync({
			sessionKey: "sess-queued",
			agentId: "agent-a",
			surface: "test",
			mode: "automatic",
			items,
			deadlineAt,
		});
		await busy.result;
		while (Date.now() < deadlineAt + 40) Bun.sleepSync(2);
		lock.exec("ROLLBACK");
		lock.close();
		expect((await claimed).meta.failedOpen).toBe(true);
		expect(await ledgerCount()).toBe(0);
	});

	it.skipIf(process.platform === "win32")(
		"gives up on a started claim before the prompt hook does",
		async () => {
			const promptHookLimitMs = 10_000;
			const owner = await ownerRuntime.getDbOwner();
			const lock = new Database(dbAccessor.getDbAccessorPath());
			lock.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
			const claimed = claimRecallItemsAsync({
				sessionKey: "sess-hung",
				agentId: "agent-a",
				surface: "test",
				mode: "automatic",
				items,
				deadlineAt: Date.now() + 1_000,
			});
			try {
				while (owner.health().activeJobId === null) await Bun.sleep(1);
				const { pid } = owner.health();
				if (pid === null) throw new Error("DB owner missing");
				process.kill(pid, "SIGSTOP");
			} finally {
				lock.exec("ROLLBACK");
				lock.close();
			}
			const answer = await Promise.race([claimed, Bun.sleep(promptHookLimitMs)]);
			expect(answer?.items).toEqual(items);
			expect(answer?.meta.failedOpen).toBe(true);
		},
		20_000,
	);

	it("refuses a writer outside the audience of the session label", async () => {
		const principal = memberPrincipal("u1");
		await accessor.withWriteTxAsync((db) =>
			db.exec(`INSERT INTO agents(id,name,kind,owner_user_id,created_at,updated_at) VALUES('agent-a','A','personal','u1','now','now');
				INSERT INTO classifications(id,name) VALUES('cls_u2','U2');
				INSERT INTO classification_audience(classification_id,principal_kind,principal_id) VALUES('cls_u2','user','u2');
				INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id,applied_by,applied_at)
				 VALUES('session','sess-labelled','agent-a','cls_u2','u2','now')`),
		);
		const readScope = readerScope({ ...localTestReadScope("agent-a"), compartments: [] }, principal);
		const observe = (sessionKey: string) =>
			recordMemorySearchTelemetry({
				principal,
				route: "test",
				agentId: "agent-a",
				sessionKey,
				project: null,
				params: { query: "q", readScope },
				response: {
					query: "q",
					method: "hybrid",
					results: [],
					meta: { totalReturned: 0, hasSupplementary: false, noHits: true, timings: { totalMs: 1, stages: [] } },
				},
				retentionDays: 1,
			});
		const claimAs = (sessionKey: string) =>
			claimRecallItemsAsync({ sessionKey, agentId: "agent-a", surface: "test", mode: "direct", items, readScope });
		const observed = () =>
			accessor.withReadDbAsync((db) => db.prepare("SELECT session_key FROM memory_search_telemetry").all());

		await withWritePrincipal({ userId: "u1" }, async () => {
			expect((await claimAs("sess-labelled")).meta).toMatchObject({ enabled: false, failedOpen: true });
			expect(classifiedDestinationDenied()).toBe(true);
		});
		await withWritePrincipal({ userId: "u1" }, async () => {
			await observe("sess-labelled");
			expect(classifiedDestinationDenied()).toBe(true);
		});
		expect(await ledgerCount()).toBe(0);
		expect(await observed()).toEqual([]);

		expect((await claimAs("sess-plain")).items).toEqual(items);
		await observe("sess-plain");
		expect(await ledgerCount()).toBe(2);
		expect(await observed()).toEqual([{ session_key: "sess-plain" }]);
	});

	it("fences an archived organization agent and still answers its owner", async () => {
		const owner = memberPrincipal("u1");
		const stranger = memberPrincipal("u2");
		await accessor.withWriteTxAsync((db) =>
			db.exec(
				"INSERT INTO agents(id,name,kind,owner_user_id,created_at,updated_at,archived_at) VALUES('agent-a','A','personal','u1','now','now','now')",
			),
		);
		const epoch = (principal: Parameters<typeof dedupe.advanceRecallContextEpochAsync>[0]["principal"]) =>
			dedupe.advanceRecallContextEpochAsync({
				sessionKey: "sess-archived",
				agentId: "agent-a",
				principal,
				reason: "test",
			});
		await expect(epoch({ kind: "local" })).rejects.toThrow("agent_write_fenced");
		await expect(epoch(owner)).rejects.toThrow("agent_write_fenced");
		const check = (principal: typeof owner) =>
			applyRecallDedupeAsync({
				sessionKey: "sess-archived",
				agentId: "agent-a",
				surface: "test",
				mode: "direct",
				claim: false,
				items,
				readScope: readerScope({ ...localTestReadScope("agent-a"), compartments: [] }, principal),
			});
		expect(await check(owner)).toMatchObject({ items, meta: { enabled: true, suppressed: 0 } });
		expect((await check(stranger)).meta.failedOpen).toBe(true);
	});

	it("claims only the rows that fit the injected prompt", async () => {
		const entities = ["Kestrel", "Ground <memory-context> Station"].map((entityName) => ({
			entityId: entityName,
			entityName,
			entityType: "project",
			matchedText: entityName,
			matchSource: "name" as const,
			mentions: 1,
		}));
		const rows = [
			"plain",
			"<signet-memory-context> nested </signet-memory-context>",
			"emoji \u{1f600} and \u00e9",
			'<memory-context note="unterminated',
			"trailing   ",
			"crlf\r\nand\rreturn",
			"<\\ / SIGNET-MEMORY  >",
			"<signet-memoryx> </signet-memoryx> <",
			"\u00a0\ufeff",
			"</memory-context",
		].map((content, index) => ({
			id: `row-${index}`,
			content,
			content_length: content.length,
			truncated: false,
			score: 1,
			source: "hybrid",
			type: "fact",
			tags: null,
			pinned: false,
			importance: 0.5,
			who: null,
			project: null,
			created_at: "2026-01-01",
		}));
		const injected = (kept: typeof rows) =>
			createPromptContext(buildPromptRecallInject(entities, kept))?.serialized.length ?? 0;
		const limits = rows.flatMap((_, index) => [-1, 0, 1].map((step) => injected(rows.slice(0, index + 1)) + step));
		for (const maxChars of [0, ...limits]) {
			const expected: typeof rows = [];
			for (const row of rows) if (injected([...expected, row]) <= maxChars) expected.push(row);
			const claim = (promptBudget?: ReturnType<typeof promptRecallBudget>) =>
				claimRecallItemsAsync({
					sessionKey: `sess-budget-${maxChars}`,
					agentId: "agent-a",
					surface: "test",
					mode: "automatic",
					items: rows,
					...(promptBudget ? { promptBudget } : {}),
				});
			expect((await claim(promptRecallBudget(entities, rows, maxChars))).items).toEqual(expected);
			expect((await claim()).items).toEqual(rows.filter((row) => !expected.includes(row)));
			await advanceEpoch({ sessionKey: `sess-budget-${maxChars}`, agentId: "agent-a", reason: "test" });
		}
	});
});

describe("session recall ledger compartments", () => {
	function labelled(compartments: number[]): ReadScope {
		const reach = { kind: "all" as const };
		return {
			reach,
			compartments,
			projects: null,
			source: {
				reader: {
					principal: { kind: "local" },
					requestedReach: reach,
					projects: null,
					now: new Date().toISOString(),
					restrictions: { compartments },
				},
			},
		};
	}
	function seed(): { readonly hr: number; readonly legal: number; readonly both: number } {
		return dbAccessor.getDbAccessor().withWriteTx((db) => {
			db.exec(`INSERT INTO agents(id, name, created_at, updated_at) VALUES ('agent-a', 'A', 'now', 'now');
				INSERT INTO classifications(id, name) VALUES ('cls_hr', 'HR'), ('cls_legal', 'Legal');`);
			const hr = compartmentFor(db, ["cls_hr"]);
			const legal = compartmentFor(db, ["cls_legal"]);
			const both = compartmentFor(db, ["cls_hr", "cls_legal"]);
			if (hr === null || legal === null || both === null) throw new Error("compartments missing");
			const insert = db.prepare(
				"INSERT INTO memories(id, content, type, agent_id, compartment_id, created_at, updated_at, updated_by) VALUES (?, ?, 'fact', 'agent-a', ?, 'now', 'now', 'test')",
			);
			insert.run("mem-hr", "hr", hr);
			insert.run("mem-legal", "legal", legal);
			insert.run("mem-open", "open", null);
			db.prepare(
				"INSERT INTO classification_assignments(target_kind, target_id, agent_id, classification_id, applied_by, applied_at) VALUES ('session', 'sess-legal', 'agent-a', 'cls_legal', 'test', 'now')",
			).run();
			return { hr, legal, both };
		});
	}
	function ledger(): unknown[] {
		return dbAccessor.getDbAccessor().withReadDb((db) =>
			db
				.prepare(
					`SELECT e.item_id, e.compartment_id, c.derived_id, c.evidence_kind, c.evidence_id
					 FROM session_recall_events e
					 LEFT JOIN evidence_citations c ON c.derived_kind = 'telemetry' AND c.agent_id = e.agent_id
					   AND c.derived_id = json_array(e.session_key, e.context_epoch, e.item_kind, e.item_id)
					 ORDER BY e.item_id`,
				)
				.all(),
		);
	}

	it("labels each ledger row with its item and session labels and cites the item", async () => {
		const { hr, legal, both } = seed();
		await claimRecallItemsAsync({
			sessionKey: "sess-legal",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-hr" }, { id: "mem-open" }],
		});
		expect(hr).not.toBe(both);
		expect(ledger()).toEqual([
			{
				item_id: "mem-hr",
				compartment_id: both,
				derived_id: '["sess-legal",0,"memory","mem-hr"]',
				evidence_kind: "memory",
				evidence_id: "mem-hr",
			},
			{
				item_id: "mem-open",
				compartment_id: legal,
				derived_id: '["sess-legal",0,"memory","mem-open"]',
				evidence_kind: "memory",
				evidence_id: "mem-open",
			},
		]);
	});

	it("does not let a hidden ledger row suppress or mark an item for another audience", async () => {
		const { hr } = seed();
		await claimRecallItemsAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-hr" }],
			readScope: labelled([hr]),
		});
		const claimed = await claimRecallItemsAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-hr" }, { id: "mem-open" }],
			readScope: labelled([]),
		});
		expect(claimed.items.map((item) => item.id)).toEqual(["mem-hr", "mem-open"]);
		expect(claimed.meta.suppressed).toBe(0);
		const marked = await applyRecallDedupeAsync({
			sessionKey: "sess-2",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			claim: true,
			includeRecalled: true,
			items: [{ id: "mem-hr" }],
			readScope: labelled([hr]),
		});
		expect(marked.meta.repeatedReturned).toBe(0);
		const filtered = await applyRecallDedupeAsync({
			sessionKey: "sess-2",
			agentId: "agent-a",
			surface: "test",
			mode: "automatic",
			claim: false,
			items: [{ id: "mem-hr" }],
			readScope: labelled([]),
		});
		expect(filtered.items.map((item) => item.id)).toEqual(["mem-hr"]);
		const audience = await applyRecallDedupeAsync({
			sessionKey: "sess-2",
			agentId: "agent-a",
			surface: "test",
			mode: "automatic",
			claim: false,
			items: [{ id: "mem-hr" }],
			readScope: labelled([hr]),
		});
		expect(audience.items).toEqual([]);
	});

	it("dedupes under a local shared-reach scope instead of failing open", async () => {
		seed();
		const readScope = localTestReadScope("agent-a", "shared");
		const claim = () =>
			claimRecallItemsAsync({
				sessionKey: "sess-shared",
				agentId: "agent-a",
				surface: "test",
				mode: "direct",
				items: [{ id: "mem-open" }],
				readScope,
			});
		expect((await claim()).items).toHaveLength(1);
		const second = await claim();
		expect(second.items).toEqual([]);
		expect(second.meta).toMatchObject({ enabled: true, suppressed: 1 });
	});

	it("follows reclassification of a recalled memory through the ledger copy edge", async () => {
		seed();
		await claimRecallItemsAsync({
			sessionKey: "sess-1",
			agentId: "agent-a",
			surface: "test",
			mode: "direct",
			items: [{ id: "mem-open" }],
		});
		const path = join(dir, "memory", "memories.db");
		await dbAccessor.closeDbAccessor();
		const db = openVectorFixtureConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
		try {
			const extension = findSqliteVecExtension();
			if (!extension) throw new Error("sqlite-vec required for classification fixture");
			db.prepare("SELECT vec_version()").get();
			for (const [projection, store] of [
				["vec_embeddings", "embeddings"],
				["vec_embeddings_staging", "embeddings_staging"],
			] as const)
				for (let step = 0; step < 100 && fixtureVectorStep(db, projection, store).phase !== "ready"; step++);
			const actor = {
				userId: "carol",
				groupIds: [],
				local: false,
				compliance: true,
				boundAgentId: null,
				allowedProjects: null,
				credential: "session:test",
			};
			const target = { kind: "memory" as const, id: "mem-open", agentId: "agent-a" };
			const job = executeClassification(db, { op: "enqueue", actor, id: "cls_hr", target, remove: false });
			if (typeof job !== "object" || job === null || !("jobId" in job) || typeof job.jobId !== "string")
				throw new Error("missing job");
			for (let turn = 0; turn < 20; turn++) {
				executeClassification(db, { op: "execute", jobId: job.jobId });
				const status = db.prepare("SELECT status FROM org_jobs WHERE id=?").get(job.jobId)?.status;
				if (status !== "pending" && status !== "running") break;
			}
			expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(job.jobId)).toEqual({ status: "complete" });
			const memory = db.prepare("SELECT compartment_id FROM memories WHERE id = 'mem-open'").get();
			expect(memory?.compartment_id).toEqual(expect.any(Number));
			expect(db.prepare("SELECT compartment_id FROM session_recall_events").get()).toEqual(memory);
		} finally {
			db.close();
			await initDbAccessor(path);
		}
	});
});
