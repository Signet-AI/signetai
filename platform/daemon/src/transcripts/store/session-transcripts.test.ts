import { normalizeSessionTranscript } from "./normalization";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type DbAccessor, closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import type { DbOwnerSubmitOptions } from "../../db/owner/client";
import type { DbOwnerRequest } from "../../db/owner/protocol";
import { dbOwnerCleanTurnRows, getDbOwnerForAccessor } from "../../db/owner/runtime";
import {
	ensureCanonicalTranscriptHistory,
	getStoredSessionTranscriptInfoAsync,
	upsertSessionTranscript,
	upsertSessionTranscriptAsync,
} from "./session-transcripts";
import { captureTranscriptOwned } from "./lifecycle";
import { appendCanonicalLiveAssistantTurn } from "../capture/capture";
import { TRANSCRIPT_CAPTURE_SESSION_LIMIT } from "../capture/queue";
import { canonicalTranscriptPath } from "./jsonl";
import { isTranscriptReadDb, transcriptTextSql } from "./transcript-reader";
import { STAGE_ROWS } from "./turn-parts";
import { appendTranscriptTurn } from "./turn-rows";

let dir = "";

describe("canonical transcript backfill of legacy records", () => {
	const roots: string[] = [];

	afterEach(async () => {
		await closeDbAccessor();
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	const collapsedLegacyTurns = [
		{ role: "user", content: "legacy prompt" },
		{ role: "unknown", content: "with a second line" },
		{ role: "assistant", content: "reply with spaces" },
	];
	const originalLegacyTranscript = "User:  legacy   prompt\n  with  a second line\n\nAssistant: reply\twith  spaces  ";

	function makeRoot(): string {
		const root = mkdtempSync(join(tmpdir(), "signet-session-transcripts-backfill-"));
		roots.push(root);
		return root;
	}

	function markerExists(root: string): boolean {
		return existsSync(join(root, "memory", ".canonical-transcript-backfill-v1.default"));
	}

	function readJsonlLines(root: string): ReadonlyArray<string> {
		return readFileSync(canonicalTranscriptPath(root, "codex"), "utf8")
			.split(/\r?\n/)
			.filter((line) => line.trim().length > 0);
	}

	function writeCollapsedLegacyRecords(
		root: string,
		sessionKey: string,
		turns: ReadonlyArray<{ readonly role: string; readonly content: string }>,
	): void {
		const jsonlPath = canonicalTranscriptPath(root, "codex");
		mkdirSync(dirname(jsonlPath), { recursive: true });
		const lines = turns.map((turn, index) =>
			JSON.stringify({
				schema: "signet.transcript.v1",
				id: `legacy-${index + 1}`,
				captured_at: "2026-04-28T00:00:00.000Z",
				agent_id: "default",
				harness: "codex",
				session_key: sessionKey,
				session_id: sessionKey,
				project: null,
				seq: index + 1,
				role: turn.role,
				content: turn.content,
				source_format: "markdown",
				source_sha256: "legacy",
			}),
		);
		writeFileSync(jsonlPath, `${lines.join("\n")}\n`, "utf8");
	}

	function writeTranscriptArtifact(root: string, sessionKey: string, transcript: string): void {
		const artifact = join(root, "memory", `2026-04-28T00-00-00Z--${sessionKey}--transcript.md`);
		mkdirSync(dirname(artifact), { recursive: true });
		writeFileSync(
			artifact,
			[
				"---",
				'kind: "transcript"',
				'agent_id: "default"',
				'harness: "codex"',
				`session_key: ${JSON.stringify(sessionKey)}`,
				`session_id: ${JSON.stringify(sessionKey)}`,
				'captured_at: "2026-04-28T00:00:00.000Z"',
				"---",
				transcript,
				"",
			].join("\n"),
			"utf8",
		);
	}

	async function insertTranscriptRow(root: string, sessionKey: string, content: string): Promise<void> {
		await initTestDbAccessor(join(root, "memory", "memories.db"), { agentsDir: root });
		await getDbAccessor().withWriteTxAsync((db) => {
			db.exec(
				`CREATE TABLE IF NOT EXISTS session_transcripts (
					session_key TEXT NOT NULL,
					content TEXT NOT NULL,
					harness TEXT,
					project TEXT,
					agent_id TEXT,
					created_at TEXT,
					updated_at TEXT
				)`,
			);
			db.prepare(
				`INSERT INTO session_transcripts (session_key, content, harness, project, agent_id, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).run(sessionKey, content, "codex", null, "default", "2026-04-28", "2026-04-28");
		});
	}

	it("settles the marker when legacy records match the Markdown they were written from", async () => {
		const root = makeRoot();
		writeCollapsedLegacyRecords(root, "legacy-session", collapsedLegacyTurns);
		writeTranscriptArtifact(root, "legacy-session", originalLegacyTranscript);

		await ensureCanonicalTranscriptHistory(root, "default");

		expect(readJsonlLines(root)).toHaveLength(3);
		expect(markerExists(root)).toBe(true);
	});

	it("settles the marker when legacy records match the DB row they were written from", async () => {
		const root = makeRoot();
		writeCollapsedLegacyRecords(root, "legacy-db-session", collapsedLegacyTurns);
		await insertTranscriptRow(root, "legacy-db-session", originalLegacyTranscript);

		await ensureCanonicalTranscriptHistory(root, "default");

		expect(readJsonlLines(root)).toHaveLength(3);
		expect(markerExists(root)).toBe(true);
	});

	it("withholds the marker when legacy records and Markdown differ by a word", async () => {
		const root = makeRoot();
		writeCollapsedLegacyRecords(root, "legacy-session", collapsedLegacyTurns);
		writeTranscriptArtifact(root, "legacy-session", originalLegacyTranscript.replace("spaces", "tabs"));

		await ensureCanonicalTranscriptHistory(root, "default");

		expect(markerExists(root)).toBe(false);
	});

	it("withholds the marker when a DB row is a whitespace-poorer copy of a current-format record", async () => {
		const root = makeRoot();
		writeTranscriptArtifact(root, "fresh-session", "User:  fresh   prompt\nAssistant: fresh\treply  ");
		await insertTranscriptRow(root, "fresh-session", "User: fresh prompt\nAssistant: fresh reply");

		await ensureCanonicalTranscriptHistory(root, "default");

		expect(readJsonlLines(root)).toHaveLength(2);
		expect(markerExists(root)).toBe(false);
	});
});

describe("session transcript live turns", () => {
	const workspace = process.env.SIGNET_PATH;
	afterEach(async () => {
		await closeDbAccessor();
		if (workspace === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = workspace;
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = "";
	});

	async function init(): Promise<DbAccessor> {
		dir = mkdtempSync(join(tmpdir(), "signet-session-transcripts-append-"));
		process.env.SIGNET_PATH = dir;
		mkdirSync(join(dir, "memory"), { recursive: true });
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
		return getDbAccessor();
	}

	const author = { userId: null, credential: "local" } as const;
	const principal = { kind: "local" } as const;

	function stop(
		sessionKey: string,
		harness: string,
		project: string | null,
		message: string,
	): Promise<boolean | "pending"> {
		return appendCanonicalLiveAssistantTurn({
			basePath: dir,
			agentId: "agent-a",
			harness,
			sessionKey,
			project,
			message,
			author,
			principal,
		});
	}

	function userTurn(sessionKey: string, harness: string, project: string | null, content: string) {
		return {
			kind: "turns",
			input: {
				basePath: dir,
				agentId: "agent-a",
				harness,
				sessionKey,
				project,
				capturedAt: new Date().toISOString(),
				sourceFormat: "live",
				turns: [{ role: "user", content }],
				projection: { author, principal, transcript: `User: ${content}` },
			},
		} as const;
	}

	function jsonlRecords(harness: string): ReadonlyArray<string> {
		const path = canonicalTranscriptPath(dir, harness);
		if (!existsSync(path)) return [];
		return readFileSync(path, "utf8")
			.split(/\r?\n/)
			.filter((line) => line.trim().length > 0);
	}

	it("rejects a live turn without an author before any transcript mutation", async () => {
		const accessor = await init();
		const turn = userTurn("missing-author", "codex", null, "missing attribution");
		Reflect.deleteProperty(turn.input.projection, "author");
		await expect(captureTranscriptOwned(turn)).rejects.toThrow("explicit author");
		expect(
			await accessor.withReadDbAsync((db) =>
				db
					.prepare(
						"SELECT (SELECT count(*) FROM session_transcripts WHERE session_key='missing-author') AS sessions, (SELECT count(*) FROM transcript_capture_jobs WHERE session_key='missing-author') AS jobs",
					)
					.get(),
			),
		).toEqual({ sessions: 0, jobs: 0 });
		expect(jsonlRecords("codex").some((line) => line.includes("missing attribution"))).toBe(false);
	});

	it("appends a Stop to the stored row through the committed turn", async () => {
		const accessor = await init();
		await upsertSessionTranscriptAsync("live-session", "User: first", "claude-code", "/repo", "agent-a");

		expect(await stop("live-session", "claude-code", "/repo", "second")).toBe(true);

		const stored = await getStoredSessionTranscriptInfoAsync("live-session", "agent-a", accessor);
		expect(stored).toMatchObject({
			content: "User: first\nAssistant: second",
			project: "/repo",
			harness: "claude-code",
		});
	});

	const split = "User: first\nAssistant: Let me check.\nAssistant: done";
	const code = "User: write it\nAssistant: Here:\n```python\ndef f():\n    return 1\n```";
	it.each([
		{ name: "a reply after text it does not hold", live: "User: first\nAssistant: done", snapshot: split, one: true },
		{
			name: "a reply split around a tool call",
			live: "User: first\nAssistant: Let me check.\ndone",
			snapshot: split,
			one: true,
			keepsLive: true,
		},
		{ name: "a multi-line answer it repeats exactly", live: code, snapshot: `User: hello\n${code}`, one: true },
		{
			name: "a flattened answer split around a tool call",
			live: code,
			snapshot: "User: write it\nAssistant: Here:\nAssistant: ```python def f(): return 1 ```",
			one: false,
			adds: "Assistant: Here:\nAssistant: ```python def f(): return 1 ```",
		},
		{
			name: "an answer indented differently",
			live: code,
			snapshot: code.replace("    return", "  return"),
			one: false,
			adds: code.replace("    return", "  return").replace("User: write it\n", ""),
		},
		{
			name: "the same words in other prompts",
			live: "User: alpha\nbeta gamma",
			snapshot: "User: alpha beta\nUser: gamma\nAssistant: tail",
			one: false,
		},
		{ name: "another prompt", live: split, snapshot: "User: later\nAssistant: done", one: false },
		{
			name: "part of a joined reply",
			live: "User: first\nAssistant: Let me check.\nall done",
			snapshot: split,
			one: false,
			adds: "Assistant: Let me check.\nAssistant: done",
		},
	])(
		"keeps one copy only when the snapshot holds the live turns: $name",
		async ({ live, snapshot, one, adds = snapshot, keepsLive = false }) => {
			const accessor = await init();
			for (const transcript of [live, snapshot])
				await upsertSessionTranscriptAsync(
					"live-session",
					transcript,
					"claude-code",
					"/repo",
					"agent-a",
					undefined,
					accessor,
					{ preserveExistingContent: true },
				);
			expect((await getStoredSessionTranscriptInfoAsync("live-session", "agent-a", accessor))?.content).toBe(
				one ? (keepsLive ? live : snapshot) : `${live}\n${adds}`,
			);
		},
	);

	it("writes a transcript of many turns in bounded jobs that maintenance and live turns cannot break", async () => {
		const accessor = await init();
		const owner = await getDbOwnerForAccessor(accessor);
		const submit = owner.submit;
		const turns = (count: number, word: string) =>
			Array.from({ length: count }, (_, i) => `${i % 2 ? "Assistant" : "User"}: ${word} ${i}`).join("\n");
		const batches: number[] = [];
		const unstaged: unknown[] = [];
		let landed = 0;
		const beforePublish = async (sessionKey: string) => {
			while (!(await dbOwnerCleanTurnRows(owner, null)).done) {}
			if (landed++ > 0) return;
			const [head] = await accessor.withReadDbAsync((db) =>
				db
					.prepare(
						"SELECT compartment_id, turn_revision FROM session_transcripts WHERE session_key = ? AND turn_storage = 1",
					)
					.all<{ compartment_id: number | null; turn_revision: number }>(sessionKey),
			);
			if (!head) return;
			await accessor.withWriteTxAsync((db) => {
				if (!isTranscriptReadDb(db)) throw new Error("Expected an owner transaction");
				const scope = { agentId: "agent-a", sessionKey, compartmentId: head.compartment_id };
				const at = "2030-01-01T00:00:00.000Z";
				appendTranscriptTurn(db, scope, head.turn_revision, { role: "user", content: "live" }, at, true);
			});
		};
		Reflect.set(owner, "submit", (request: DbOwnerRequest, options: DbOwnerSubmitOptions) => {
			if (request.kind === "transcript_turn_stage" && request.input.op === "batch")
				batches.push(request.input.batch.insert.length + request.input.batch.retire.length);
			if (request.kind !== "session_transcript_write") return submit(request, options);
			const handle = (async () => {
				if (request.input.staged) await beforePublish(request.input.sessionKey);
				const result = await submit(request, options).result;
				if (!request.input.staged) unstaged.push(result);
				return result;
			})();
			return {
				...submit(
					{ kind: "query", statement: { sql: "SELECT 1", result: "get", readonly: true } },
					{ ...options, lane: "read" },
				),
				result: handle,
			};
		});
		const write = (key: string, text: string, options = {}) =>
			upsertSessionTranscriptAsync(key, text, "codex", null, "agent-a", undefined, accessor, options);
		const text = async (key: string) => (await getStoredSessionTranscriptInfoAsync(key, "agent-a", accessor))?.content;
		try {
			expect(() =>
				upsertSessionTranscript("sync", turns(5_000, "first"), "codex", null, "agent-a", undefined, accessor),
			).toThrow("Transcript turns require staging");
			expect(await text("sync")).toBeUndefined();
			landed = 1;
			expect(await write("new", turns(5_000, "first"))).toBe(true);
			expect(await text("new")).toBe(turns(5_000, "first"));
			landed = 0;
			expect(await write("new", turns(4_000, "changed"))).toBe(true);
			expect(await text("new")).toBe(`${turns(4_000, "changed")}\nUser: live`);
			expect(await write("new", turns(3_000, "shorter"), { preserveLongerContent: true })).toBe(true);
			expect(await text("new")).toBe(`${turns(4_000, "changed")}\nUser: live`);
		} finally {
			Reflect.set(owner, "submit", submit);
		}
		expect(unstaged).toEqual(["stage", "stage", "written"]);
		expect(landed).toBeGreaterThan(1);
		expect(batches.length).toBeGreaterThan(10);
		expect(Math.max(...batches)).toBeLessThanOrEqual(STAGE_ROWS);
	}, 60_000);

	const answer = code.slice(code.indexOf("Here:"));
	it.each([
		{
			name: "one reply",
			live: code,
			file: [
				["user", "write it"],
				["assistant", answer],
			],
			stored: code,
		},
		{
			name: "turns the live copy does not hold",
			live: code,
			file: [
				["user", "hello"],
				["user", "write it"],
				["assistant", answer],
				["user", "bye"],
			],
			stored: `User: hello\n${code}\nUser: bye`,
		},
		{
			name: "a reply split around a tool call",
			live: code,
			file: [
				["user", "write it"],
				["assistant", "Here:"],
				["assistant", answer.slice(6)],
			],
			stored: code,
		},
		{
			name: "a split reply between prompts sent one after the other",
			live: `User: one\nUser: two\n${code}`,
			file: [
				["user", "one"],
				["user", "two"],
				["user", "write it"],
				["assistant", "Here:"],
				["assistant", answer.slice(6)],
				["user", "three"],
				["user", "four"],
			],
			stored: `User: one\nUser: two\n${code}\nUser: three\nUser: four`,
		},
	])(
		"keeps one copy with its line breaks when a Claude Code session file has $name",
		async ({ live, file, stored }) => {
			const accessor = await init();
			const rows = file.map(([role, text]) => ({ type: role, message: { role, content: [{ type: "text", text }] } }));
			const snapshot = normalizeSessionTranscript("claude-code", rows.map((row) => JSON.stringify(row)).join("\n"));
			expect(snapshot).not.toContain("def f():\n");
			for (const transcript of [live, snapshot, snapshot])
				await upsertSessionTranscriptAsync(
					"live-session",
					transcript,
					"claude-code",
					"/repo",
					"agent-a",
					undefined,
					accessor,
					{ preserveExistingContent: true },
				);
			expect((await getStoredSessionTranscriptInfoAsync("live-session", "agent-a", accessor))?.content).toBe(stored);
		},
	);

	it("merges a long live reply within the write deadline, however many replies come before its match", async () => {
		const accessor = await init();
		const live = `User: go\nAssistant: ${"a long line of a reply\n".repeat(40_000)}end`;
		const flat = live.slice(live.indexOf("a long")).replaceAll("\n", " ");
		const snapshot = `User: go\n${"Assistant: step\n".repeat(20_000)}Assistant: ${flat}`;
		for (const transcript of [live, snapshot])
			expect(
				await upsertSessionTranscriptAsync("live-session", transcript, "x", "/repo", "agent-a", undefined, accessor, {
					preserveExistingContent: true,
				}),
			).toBe(true);
		const stored = (await getStoredSessionTranscriptInfoAsync("live-session", "agent-a", accessor))?.content;
		expect(stored).toHaveLength(snapshot.length);
	}, 30_000);

	it("commits upserts and concurrent live turns through the database owner without a local write", async () => {
		const accessor = await init();
		const { dbOwnerQuery, getDbOwner, ownerStatement } = await import("../../db/owner/runtime");
		await dbOwnerQuery(ownerStatement("SELECT 1", [], "get"), { operation: "test.transcript.owner.ready" });
		const owner = await getDbOwner();
		expect(owner.health().pid).toBeGreaterThan(0);
		expect(owner.health().pid).not.toBe(process.pid);
		const local = spyOn(accessor, "withWriteTxAsync").mockImplementation(() => {
			throw new Error("request-thread transcript write");
		});
		try {
			expect(
				await upsertSessionTranscriptAsync("owner-session", "User: first", "claude-code", "/repo", "agent-a"),
			).toBe(true);
			const replies = Array.from({ length: 2 * TRANSCRIPT_CAPTURE_SESSION_LIMIT }, (_, i) => `concurrent ${i}`);
			for (let offset = 0; offset < replies.length; offset += TRANSCRIPT_CAPTURE_SESSION_LIMIT) {
				const batch = replies.slice(offset, offset + TRANSCRIPT_CAPTURE_SESSION_LIMIT);
				expect(await Promise.all(batch.map((reply) => stop("owner-session", "claude-code", null, reply)))).toEqual(
					batch.map(() => true),
				);
			}
			expect(await stop("owner-session", "claude-code", null, "retried")).toBe(true);
			expect(await captureTranscriptOwned(userTurn("owner-session", "claude-code", "/repo", "again"))).toBe(true);
			expect(await stop("owner-session", "claude-code", null, "retried")).toBe(true);
			const row = await dbOwnerQuery<{ content: string; project: string; agent_id: string }>(
				ownerStatement(
					`SELECT ${transcriptTextSql("t")} AS content, project, agent_id FROM session_transcripts t WHERE session_key = ? AND agent_id = ?`,
					["owner-session", "agent-a"],
					"get",
				),
				{ operation: "test.transcript.owner.readback" },
			);
			expect(row.agent_id).toBe("agent-a");
			expect(row.project).toBe("/repo");
			const lines = row.content.split("\n");
			expect([...lines].sort()).toEqual(
				[
					"User: first",
					...replies.map((reply) => `Assistant: ${reply}`),
					"Assistant: retried",
					"User: again",
					"Assistant: retried",
				].sort(),
			);
			expect(lines.slice(-3)).toEqual(["Assistant: retried", "User: again", "Assistant: retried"]);
			expect(local).not.toHaveBeenCalled();
		} finally {
			local.mockRestore();
		}
	});

	it("keeps the Stop pending without overwriting the row when the store read fails", async () => {
		const accessor = await init();
		await upsertSessionTranscriptAsync("live-session", "User: first", "claude-code", "/repo", "agent-a");
		const { dbOwnerQuery, ownerStatement } = await import("../../db/owner/runtime");
		const rename = (from: string, to: string) =>
			dbOwnerQuery(ownerStatement(`ALTER TABLE session_transcripts RENAME COLUMN ${from} TO ${to}`, [], "run"), {
				operation: "test.transcript.owner.rename",
				lane: "write",
			});
		await rename("content", "unavailable_content");
		try {
			expect(await stop("live-session", "claude-code", "/repo", "second")).toBe("pending");
		} finally {
			await rename("unavailable_content", "content");
		}

		const stored = await getStoredSessionTranscriptInfoAsync("live-session", "agent-a", accessor);
		expect(stored?.content).toBe("User: first");
	});

	it("keeps the stored project when a Stop has no project", async () => {
		const accessor = await init();
		await upsertSessionTranscriptAsync("live-session", "User: first", "claude-code", "/repo", "agent-a");

		expect(await stop("live-session", "claude-code", null, "second")).toBe(true);

		const stored = await getStoredSessionTranscriptInfoAsync("live-session", "agent-a", accessor);
		expect(stored).toMatchObject({ content: "User: first\nAssistant: second", project: "/repo" });
	});

	it("commits a Stop to the exact session key without copying a row stored under an alias", async () => {
		const accessor = await init();
		const hyphenKey = "019f3a7a-218f-7000-b6a3-0dcc8801a625";
		const colonKey = "019f3a7a-218f:7000:b6a3-0dcc8801a625";
		await upsertSessionTranscriptAsync(hyphenKey, "User: first", "oh-my-pi", "/repo", "agent-a");

		expect(await stop(colonKey, "oh-my-pi", "/repo", "second")).toBe(true);

		const rows = await accessor.withReadDbAsync(
			(db) =>
				db
					.prepare(
						`SELECT session_key, ${transcriptTextSql("t")} AS content FROM session_transcripts t WHERE agent_id = ? ORDER BY session_key`,
					)
					.all("agent-a") as Array<{ session_key: string; content: string }>,
		);
		expect(rows).toEqual([
			{ session_key: hyphenKey, content: "User: first" },
			{ session_key: colonKey, content: "Assistant: second" },
		]);
	});
});
