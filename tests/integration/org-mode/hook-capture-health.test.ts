import { join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { OrgDaemon } from "./daemon";
import { Fixture, type User } from "./fixture";
import { record, request, success } from "./http";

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
