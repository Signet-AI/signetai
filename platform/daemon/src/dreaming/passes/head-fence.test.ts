import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import type { DbOwnerDreamingPassFinalize } from "../../db/owner/protocol";
import { commitCuratedMemoryHeadInDb, executeMemoryHead } from "../head/owner";
import { MEMORY_HEAD_MAX_TOKENS, type MemoryHeadCommitInput, type MemoryHeadCommitter } from "../head/head";
import { countTokens } from "../../recall/text/tokenizer";
import { finalizeDreamingPassInDb } from "./dreaming";
import { getDreamingCapability, searchDreamingEvidenceInDb } from "../operations/capabilities";

const quote = "Acme moved to edge runtime in Q2.";

describe("content pass memory-head fence", () => {
	let dir = "";

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-head-fence-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		await initDbAccessor(join(dir, "memory", "memories.db"));
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
				 VALUES ('e-acme', 'Acme', 'acme', 'project', 'agent-a', 1, 0, datetime('now'), datetime('now'))`,
			).run();
			db.prepare(
				`INSERT INTO entity_aspects
				 (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
				 VALUES ('a-main', 'e-acme', 'agent-a', 'general', 'general', 0.5, datetime('now'), datetime('now'))`,
			).run();
			db.prepare(
				`INSERT INTO memories
				 (id, content, source_type, memory_kind, visibility, agent_id, created_at, updated_at)
				 VALUES ('mem-1', ?, 'manual', 'episodic', 'normal', 'agent-a', datetime('now'), datetime('now'))`,
			).run(quote);
			db.prepare(
				`INSERT INTO memories
				 (id, content, source_type, memory_kind, visibility, agent_id, created_at, updated_at)
				 VALUES ('mem-2', 'Acme ships weekly.', 'manual', 'episodic', 'normal', 'agent-a', datetime('now'), datetime('now'))`,
			).run();
		});
	});

	afterEach(async () => {
		await closeDbAccessor();
		rmSync(dir, { recursive: true, force: true });
	});

	function start(passId: string): void {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES (?, 'agent-a', 'incremental-content', 'running')",
			).run(passId);
		});
	}

	function head(): { revision: number; isCurrent: number; content: string } {
		return getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT revision, is_current AS isCurrent, content FROM memory_md_heads WHERE agent_id = 'agent-a'")
					.get() as { revision: number; isCurrent: number; content: string },
		);
	}

	function input(passId: string, entries: MemoryHeadCommitInput["entries"]): MemoryHeadCommitInput {
		return { agentId: "agent-a", passId, entries };
	}

	const acme = { entryId: "acme", text: quote, support: [{ source_ref: "memory:mem-1", quote }] };

	const committer: MemoryHeadCommitter = {
		read: async () => ({}),
		commit: async () => ({ ok: false }),
	};

	async function supersede(passId: string, inProcess = true): Promise<void> {
		const capability = getDreamingCapability(
			{
				accessor: getDbAccessor(),
				agentId: "agent-a",
				actor: "dreaming",
				passId,
				...(inProcess ? { memoryHeadCommitter: committer } : {}),
			},
			"apply_ontology_ops",
		);
		const evidence = [{ source_ref: "memory:mem-1", source_kind: "manual", source_id: "mem-1", quote }];
		for (const [operation, value] of [
			["add_claim_value", "edge runtime"],
			["supersede_claim_value", "edge runtime in Q2"],
		] as const) {
			const result = await capability?.invoke({
				agentId: "agent-a",
				operations: [
					{ operation, payload: { entityId: "e-acme", aspectId: "a-main", claimKey: "runtime", value }, evidence },
				],
			});
			expect(result).toMatchObject({ ok: true, items: [{ ok: true }] });
		}
	}

	it("publishes over invalidations the running pass caused itself", async () => {
		start("pass-own");
		await supersede("pass-own");
		expect(head().revision).toBeGreaterThan(0);

		const result = getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-own", [acme])));

		expect(result).toMatchObject({ ok: true, code: "COMMITTED" });
		expect(head()).toMatchObject({ isCurrent: 1, content: `- ${quote}` });
	});

	it("still fences a pass when a correction lands outside it", async () => {
		start("pass-ext");
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memories SET content = 'Acme ships daily.' WHERE id = 'mem-2'").run();
		});
		await supersede("pass-ext");

		const result = getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-ext", [acme])));

		expect(result).toMatchObject({ ok: false, code: "STALE_HEAD" });
		expect(head().isCurrent).toBe(0);
	});

	it("refuses an unfinished artifact as evidence and as head support until it ends", () => {
		const first = "User: Acme moved to edge runtime.";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"INSERT INTO session_transcripts (agent_id, session_key, content, created_at) VALUES ('agent-a', 'live-session', ?, datetime('now'))",
			).run(first);
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token, captured_at, content, updated_at)
				 VALUES ('agent-a', 'live.md', 'sha', 'transcript', 'live-session', 'live-session', 'token', datetime('now'), ?, datetime('now'))`,
			).run(first);
		});
		start("pass-live");
		const read = () =>
			getDbAccessor().withReadDb((db) =>
				searchDreamingEvidenceInDb(db, { agentId: "agent-a", passId: "pass-live", sourceRef: "artifact:live.md" }),
			);
		expect(read()).toMatchObject({ ok: false });

		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memory_artifacts SET content = ?, source_sha256 = 'sha2' WHERE source_path = 'live.md'").run(
				`${first}\nUser: Correction, Acme stayed on the old runtime.`,
			);
		});
		const cite = {
			entryId: "live",
			text: "Acme moved to edge runtime.",
			support: [{ source_ref: "artifact:live.md", quote: first }],
		};
		expect(
			getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-live", [cite]))),
		).toMatchObject({ ok: false, code: "INVALID_PROVENANCE" });

		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memory_artifacts SET ended_at = datetime('now') WHERE source_path = 'live.md'").run();
		});
		expect(read()).toMatchObject({ ok: true });
		expect(
			getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-live", [cite]))),
		).toMatchObject({ ok: true, code: "COMMITTED" });
	});

	it("does not let a caller-supplied pass id absorb writes made outside the pass", async () => {
		start("pass-route");
		await supersede("pass-route", false);

		const result = getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-route", [acme])));

		expect(result).toMatchObject({ ok: false, code: "STALE_HEAD" });
	});

	it("reports head token use against its budget and rejects an over-budget head with its count", () => {
		const read = (passId?: string) =>
			getDbAccessor().withWriteTx((db) =>
				executeMemoryHead(
					db,
					dir,
					passId === undefined
						? { action: "read", agentId: "agent-a" }
						: { action: "read", agentId: "agent-a", passId },
				),
			);
		const acmeTokens = countTokens(`- ${quote}`);
		start("pass-first");
		expect(
			getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-first", [acme]))),
		).toMatchObject({ ok: true, code: "COMMITTED" });
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE dreaming_passes SET status = 'completed' WHERE id = 'pass-first'").run();
		});
		start("pass-second");

		expect(read()).toMatchObject({ maxTokens: MEMORY_HEAD_MAX_TOKENS, tokens: acmeTokens });
		expect(read("pass-second")).toMatchObject({ committedEntries: [acme], committedTokens: acmeTokens });

		const oversized = getDbAccessor().withWriteTx((db) =>
			commitCuratedMemoryHeadInDb(
				db,
				input("pass-second", [{ ...acme, text: `${quote} ${"Acme ships weekly. ".repeat(250)}` }]),
			),
		) as { ok: boolean; code: string; error: string; tokens: number; maxTokens: number };

		expect(oversized).toMatchObject({ ok: false, code: "INVALID_HEAD", maxTokens: MEMORY_HEAD_MAX_TOKENS });
		expect(oversized.tokens).toBeGreaterThan(MEMORY_HEAD_MAX_TOKENS);
		expect(oversized.error).toContain(`head is ${oversized.tokens} tokens`);
		expect(head()).toMatchObject({ isCurrent: 1, content: `- ${quote}` });
	});

	it("shows the running pass its committed entries after its own writes stale the head", async () => {
		const weekly = {
			entryId: "weekly",
			text: "Acme ships weekly.",
			support: [{ source_ref: "memory:mem-2", quote: "Acme ships weekly." }],
		};
		start("pass-first");
		getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-first", [weekly, acme])));
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE dreaming_passes SET status = 'completed' WHERE id = 'pass-first'").run();
		});
		start("pass-second");
		await supersede("pass-second");
		const read = (passId?: string) =>
			getDbAccessor().withWriteTx((db) =>
				executeMemoryHead(
					db,
					dir,
					passId === undefined
						? { action: "read", agentId: "agent-a" }
						: { action: "read", agentId: "agent-a", passId },
				),
			);

		const general = read();
		const own = read("pass-second");

		expect(general).toMatchObject({ status: "stale", content: null, entries: [] });
		expect(general).not.toHaveProperty("committedEntries");
		expect(own.committedEntries).toEqual([weekly, acme]);
		expect(
			getDbAccessor().withWriteTx((db) =>
				commitCuratedMemoryHeadInDb(db, input("pass-second", own.committedEntries as MemoryHeadCommitInput["entries"])),
			),
		).toMatchObject({ ok: true, code: "COMMITTED" });
		expect(head()).toMatchObject({ isCurrent: 1, content: `- Acme ships weekly.\n- ${quote}` });
	});

	it("never returns committed entries whose evidence is gone, and clears the head only when none survive", async () => {
		const weekly = {
			entryId: "weekly",
			text: "Acme ships weekly.",
			support: [{ source_ref: "memory:mem-2", quote: "Acme ships weekly." }],
		};
		start("pass-first");
		getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-first", [weekly])));
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE dreaming_passes SET status = 'completed' WHERE id = 'pass-first'").run();
		});
		start("pass-lazy");
		expect(getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-lazy", [])))).toMatchObject({
			ok: false,
			code: "INVALID_HEAD",
		});
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE dreaming_passes SET status = 'failed' WHERE id = 'pass-lazy'").run();
			db.prepare("DELETE FROM memories WHERE id = 'mem-2'").run();
		});
		start("pass-after-delete");

		const own = getDbAccessor().withWriteTx((db) =>
			executeMemoryHead(db, dir, { action: "read", agentId: "agent-a", passId: "pass-after-delete" }),
		);
		const cleared = getDbAccessor().withWriteTx((db) =>
			commitCuratedMemoryHeadInDb(db, input("pass-after-delete", [])),
		);

		expect(own.committedEntries).toEqual([]);
		expect(JSON.stringify(own)).not.toContain("Acme ships weekly.");
		expect(cleared).toMatchObject({ ok: true, code: "COMMITTED" });
		expect(head()).toMatchObject({ isCurrent: 1, content: "" });
	});

	it("keeps an entry with its surviving support and refuses to clear over it or over unreadable provenance", async () => {
		const both = {
			entryId: "both",
			text: "Acme ships weekly.",
			support: [
				{ source_ref: "memory:mem-2", quote: "Acme ships weekly." },
				{ source_ref: "memory:mem-1", quote },
			],
		};
		start("pass-first");
		getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-first", [both])));
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE dreaming_passes SET status = 'completed' WHERE id = 'pass-first'").run();
			db.prepare("DELETE FROM memories WHERE id = 'mem-2'").run();
		});
		start("pass-partial");

		const own = getDbAccessor().withWriteTx((db) =>
			executeMemoryHead(db, dir, { action: "read", agentId: "agent-a", passId: "pass-partial" }),
		);
		const empty = getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-partial", [])));
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE memory_head_revision_entries SET provenance_json = '{\"x\":1}'").run();
		});
		const unreadable = getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-partial", [])));

		expect(own.committedEntries).toEqual([{ ...both, support: [{ source_ref: "memory:mem-1", quote }] }]);
		expect(empty).toMatchObject({ ok: false, code: "INVALID_HEAD" });
		expect(unreadable).toMatchObject({ ok: false, code: "INVALID_HEAD" });
		expect(head().content).toBe("- Acme ships weekly.");
	});

	it("leaves the head current after finalization rewrites the pass's transcript nodes", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO session_summaries
				 (id, project, depth, kind, content, token_count, earliest_at, latest_at, session_key, harness, agent_id, source_type, created_at)
				 VALUES ('summary-1', 'acme', 0, 'session', 'Old summary.', 2, datetime('now'), datetime('now'), 'session-1', 'claude-code', 'agent-a', 'summary', datetime('now'))`,
			).run();
		});
		start("pass-final");
		const finalize: DbOwnerDreamingPassFinalize = {
			passId: "pass-final",
			mode: "incremental-content",
			agentId: "agent-a",
			scopes: ["agent-a"],
			transcriptManifestEntries: [
				{
					scope: "agent-a",
					content: "User: Acme moved to edge runtime in Q2.",
					source: {
						id: "session-1",
						completed: true,
						project: "acme",
						harness: "claude-code",
						capturedAt: "2026-10-01T00:00:00.000Z",
					},
				},
			],
			tokensConsumed: 0,
			inputTokens: null,
			outputTokens: null,
			cacheReadTokens: null,
			cacheCreationTokens: null,
			peakContextTokens: null,
			totalCost: null,
			inferenceTargetsJson: null,
			applied: 0,
			failed: 0,
			summary: "fixture",
			rejectedEvidence: [],
			memoryHeadCommitInput: input("pass-final", [acme]),
			hasBacklogByScope: [],
			nextWatermarkByScope: [],
		};

		getDbAccessor().withWriteTx((db) => finalizeDreamingPassInDb(db, finalize));

		expect(head()).toMatchObject({ isCurrent: 1, content: `- ${quote}` });
	});

	it("removes several retained entries in one commit", async () => {
		start("pass-first");
		const entries = ["one", "two", "three"].map((entryId) => ({ ...acme, entryId }));
		expect(
			getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-first", entries))),
		).toMatchObject({ ok: true, code: "COMMITTED" });
		getDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE dreaming_passes SET status = 'completed' WHERE id = 'pass-first'").run();
		});
		start("pass-second");

		const result = getDbAccessor().withWriteTx((db) => commitCuratedMemoryHeadInDb(db, input("pass-second", [acme])));

		expect(result).toMatchObject({ ok: true, code: "COMMITTED" });
		const removed = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						"SELECT entry_id FROM memory_head_revision_entries WHERE agent_id = 'agent-a' AND operation = 'remove' ORDER BY entry_id",
					)
					.all() as Array<{ entry_id: string }>,
		);
		expect(removed.map((row) => row.entry_id)).toEqual(["one", "three", "two"]);
	});
});
