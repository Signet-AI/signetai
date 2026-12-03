import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import { OrgDaemon } from "./daemon";
import { Fixture, type User } from "./fixture";
import { record, request, success, until } from "./http";

test("a prompt flood past the live-turn caps is recorded and drains in order on a real daemon", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon);
		const alice = fixture.user("alice");
		const dbPath = join(daemon.workspace, "data/signet.db");
		const jsonl = join(resolveWorkspaceLayout(daemon.workspace).transcripts, "codex", "transcript.jsonl");
		const rows = () => {
			const db = new Database(dbPath, { readonly: true });
			try {
				return db
					.query<{ status: string; n: number }, []>(
						"SELECT status, COUNT(*) AS n FROM transcript_capture_jobs WHERE source_identity >= 'live-turns:' AND source_identity < 'live-turns;' GROUP BY status",
					)
					.all();
			} finally {
				db.close();
			}
		};
		await mkdir(dirname(jsonl), { recursive: true });
		await mkdir(`${jsonl}.lock`);
		await writeFile(
			join(`${jsonl}.lock`, "owner.json"),
			JSON.stringify({ pid: process.pid, token: "held-by-test", created_at: new Date().toISOString() }),
		);
		const sent = new Map<string, string[]>();
		const sessions = ["flood-a", "flood-b", "flood-c", "flood-d", "flood-e"];
		for (let turn = 0; turn < 32; turn++)
			for (const sessionKey of sessions) {
				const count = sessionKey === "flood-a" ? 2 : 1;
				for (let copy = 0; copy < count; copy++) {
					const userMessage = `${sessionKey} turn ${turn}.${copy} FLOODMARK`;
					const response = success(
						await request(daemon.origin, "/api/hooks/user-prompt-submit", alice.connector, "POST", {
							agentId: alice.agentId,
							sessionKey,
							harness: "codex",
							userMessage,
						}),
						`prompt ${userMessage}`,
					);
					expect(response.captured).toBeUndefined();
					sent.set(sessionKey, [...(sent.get(sessionKey) ?? []), userMessage]);
				}
			}
		const queued = Object.fromEntries(rows().map((row) => [row.status, row.n]));
		expect(Object.values(queued).reduce((total, n) => total + n, 0)).toBe(192);
		expect(queued.deferred).toBeGreaterThan(0);
		await rm(`${jsonl}.lock`, { recursive: true, force: true });
		await until(async () => rows().length === 0, "flooded turns drained", 180_000);
		const records = (await readFile(jsonl, "utf8"))
			.trim()
			.split("\n")
			.map((line) => record(JSON.parse(line)));
		for (const [sessionKey, messages] of sent)
			expect(records.filter((line) => line.session_key === sessionKey).map((line) => line.content)).toEqual(messages);
	} finally {
		await daemon.dispose();
	}
}, 600_000);

test("members see their own capture health in status and never another principal's captures", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon);
		const alice = fixture.user("alice");
		const bob = fixture.user("bob");
		const dbPath = join(daemon.workspace, "data/signet.db");
		const own = async (user: User) =>
			record(
				record(
					success(await request(daemon.origin, "/api/status", user.session), `status for ${user.name}`).transcripts,
				).capture,
			);
		const seed = (user: User, agentId: string, sessionKey: string, statuses: readonly string[]) => {
			const db = new Database(dbPath);
			try {
				for (const [index, status] of statuses.entries()) {
					const id = `tcj_${user.name}_${sessionKey}_${index}`;
					db.query(
						`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript, raw_transcript, source_identity, source_sha256, captured_at, summary_status, status, attempts, max_attempts, error, created_at, updated_at)
						 VALUES (?, ?, 'codex', ?, ?, '', ?, ?, 'seeded', '2026-01-01T00:00:00.000Z', 'not_requested', ?, 2, 5, 'seeded', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
					).run(
						id,
						agentId,
						sessionKey,
						sessionKey,
						JSON.stringify({
							schema: "signet.live-turns.v1",
							author: { userId: user.id, credential: `session:${user.name}` },
							...(status === "dropped" ? { dropped: "backlog_full" } : {}),
							turns: [{ role: "user", content: status === "dropped" ? "" : `${user.name} kept evidence` }],
						}),
						`live-turns:${id}`,
						status,
					);
				}
			} finally {
				db.close();
			}
		};
		const empty = { scope: "own", quarantined: 0, stuckSessions: 0, waiting: 0, dropped: 0 };
		expect(await own(alice)).toEqual(empty);

		await daemon.stop();
		seed(alice, alice.agentId, "alice-session", ["quarantined", "dropped", "dropped"]);
		await daemon.start();
		const aliceHealth = { scope: "own", quarantined: 1, stuckSessions: 0, waiting: 0, dropped: 2 };
		expect(await own(alice)).toEqual(aliceHealth);
		expect(await own(bob)).toEqual(empty);
		const diagnostics = await request(
			daemon.origin,
			`/api/diagnostics/transcripts?agentId=${alice.agentId}`,
			alice.session,
		);
		expect(diagnostics.status).toBe(403);

		await daemon.stop();
		seed(bob, bob.agentId, "bob-session", ["quarantined", "dropped"]);
		seed(bob, "default", "bob-shared-session", ["quarantined"]);
		seed(bob, alice.agentId, "bob-in-alice-agent", ["dropped"]);
		await daemon.start();
		expect(await own(alice)).toEqual(aliceHealth);
		expect(await own(bob)).toEqual({ scope: "own", quarantined: 2, stuckSessions: 0, waiting: 0, dropped: 2 });
	} finally {
		await daemon.dispose();
	}
}, 300_000);
