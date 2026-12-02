import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import {
	bodyText,
	compartmentCount,
	connectorKey,
	convert,
	documentMarker,
	evidenceRows,
	invite,
	login,
	memoryMarker,
	personalDaemon,
	researchMarker,
	scratchMarker,
	seedPersonalWorkspace,
	socketRequest,
	soulMarker,
	transcriptMarker,
	userMarker,
	waitConverted,
	cli,
} from "./conversion-support";
import { record, request, success, until } from "./http";

const hiddenMarkers = [
	memoryMarker,
	researchMarker,
	scratchMarker,
	documentMarker,
	transcriptMarker,
	soulMarker,
	userMarker,
];

test("a personal workspace converts in place: private by default, harnesses keep capturing, members see nothing", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const workspace = daemon.workspace;
		const db = new Database(resolveWorkspaceLayout(workspace).database);
		db.query("UPDATE memories SET agent_id='' WHERE content LIKE ?").run(`%${researchMarker}%`);
		db.query("DELETE FROM agents WHERE id='scratchpad'").run();
		db.close();
		const refused = await convert(daemon);
		expect(refused.code).not.toBe(0);
		expect(refused.stderr + refused.stdout).toContain("null_agent_rows");
		const repaired = new Database(resolveWorkspaceLayout(workspace).database);
		repaired.query("UPDATE memories SET agent_id='research' WHERE agent_id=''").run();
		repaired.close();
		const before = evidenceRows(daemon);
		expect(bodyText({ body: before })).toContain(memoryMarker);

		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		expect(existsSync(join(workspace, "agents/default/SOUL.md"))).toBe(true);
		expect(await readFile(join(workspace, "SOUL.md"), "utf8").catch(() => null)).toBeNull();
		expect(await readFile(join(workspace, "AGENTS.md"), "utf8")).toContain("Organization instructions");
		expect(await readFile(join(workspace, "agent.yaml"), "utf8")).toContain("mode: team");

		await daemon.restart();
		const status = await waitConverted(daemon);
		expect(status.labeling).toEqual({ done: true });
		const health = record((await request(daemon.origin, "/health")).body);
		expect(record(health.organizationMode)).toMatchObject({ requiresTeam: true, blocked: false });

		const after = evidenceRows(daemon);
		expect(after).toEqual(before);
		expect(compartmentCount(daemon, "memories")).toBeGreaterThan(0);

		const key = await connectorKey(daemon, "claude-code");
		const harness = { bearer: key };
		const whoami = record(success(await request(daemon.origin, "/api/auth/whoami", harness), "harness whoami"));
		expect(record(whoami.credential).agentId).toBe("default");
		success(
			await request(daemon.origin, "/api/hooks/session-start", harness, "POST", {
				agentId: "default",
				sessionKey: "after-conversion",
				harness: "claude-code",
			}),
			"harness session start",
		);
		const prompted = success(
			await request(daemon.origin, "/api/hooks/user-prompt-submit", harness, "POST", {
				agentId: "default",
				sessionKey: "after-conversion",
				harness: "claude-code",
				userMessage: "dark roast preference",
				prompt: "dark roast preference",
			}),
			"harness prompt",
		);
		expect(bodyText({ body: prompted })).not.toContain("401");
		const captured = success(
			await request(daemon.origin, "/api/memory/remember", harness, "POST", {
				content: "Captured after conversion quokkaAfter.",
			}),
			"harness capture",
		);
		expect(captured).toBeTruthy();

		const alice = await login(daemon, "alice");
		const mine = await request(daemon.origin, "/api/memories?limit=100&agent_id=default", alice);
		expect(mine.status).toBe(200);
		expect(bodyText(mine)).toContain(memoryMarker);
		expect(bodyText(mine)).toContain("quokkaAfter");
		const research = await request(daemon.origin, "/api/memories?limit=100&agent_id=research", alice);
		expect(bodyText(research)).toContain(researchMarker);
		const scratch = await request(daemon.origin, "/api/memories?limit=100&agent_id=scratchpad", alice);
		expect(bodyText(scratch)).toContain(scratchMarker);
		const aliceStart = await request(daemon.origin, "/api/hooks/session-start", alice, "POST", {
			agentId: "default",
			sessionKey: "alice-identity",
			harness: "claude-code",
		});
		expect(bodyText(aliceStart)).toContain(soulMarker);

		const bob = await invite(daemon, alice, "bob", "member");
		const carla = await invite(daemon, alice, "carla", "admin");
		for (const outsider of [bob, carla]) {
			const agents = bodyText(await request(daemon.origin, "/api/agents", outsider));
			expect(agents).not.toContain('"default"');
			expect(agents).not.toContain('"research"');
			const hidden = await request(daemon.origin, "/api/memories?limit=100&agent_id=default", outsider);
			const absent = await request(daemon.origin, "/api/memories?limit=100&agent_id=missing-agent", outsider);
			expect(hidden.status).toBe(absent.status);
			expect(hidden.body).toEqual(absent.body);
			for (const agent of ["default", "research", "scratchpad"]) {
				const byId = await request(daemon.origin, `/api/agents/${agent}`, outsider);
				const missing = await request(daemon.origin, "/api/agents/missing-agent", outsider);
				expect(byId.status).toBe(404);
				expect(byId.body).toEqual(missing.body);
			}
			for (const path of ["/api/memories?limit=200", "/api/memory/search?q=quokka&limit=50"]) {
				const reply = await request(daemon.origin, path, outsider);
				for (const marker of hiddenMarkers) expect(bodyText(reply)).not.toContain(marker);
			}
			const start = await request(daemon.origin, "/api/hooks/session-start", outsider, "POST", {
				sessionKey: `outsider-${crypto.randomUUID()}`,
				harness: "claude-code",
			});
			for (const marker of hiddenMarkers) expect(bodyText(start)).not.toContain(marker);
		}

		const revert = await socketRequest(daemon, `/api/org/convert/${String(status.jobId)}/revert`, "POST", {});
		expect(revert.status).toBe(409);
		expect(record(revert.body).reason).toBe("conversion_has_members");

		const mcp = await socketRequest(daemon, "/mcp", "POST", {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "memory_list", arguments: {} },
		});
		expect(mcp.status).toBe(403);
		expect(record(mcp.body).reason).toBe("agent_required");
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("revert inside the window restores personal mode with evidence captured after conversion", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const before = evidenceRows(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		await daemon.restart();
		await waitConverted(daemon);
		const harness = { bearer: await connectorKey(daemon, "claude-code") };
		success(
			await request(daemon.origin, "/api/memory/remember", harness, "POST", {
				content: "Captured during the organization window quokkaWindow.",
			}),
			"capture after conversion",
		);
		const reverted = await cli(daemon, ["org", "convert", "--revert", "--no-restart", "--json"]);
		expect(reverted.code, reverted.stderr).toBe(0);
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toContain("mode: local");
		await daemon.restart();
		const health = record((await request(daemon.origin, "/health")).body);
		expect(record(health.organizationMode)).toMatchObject({ requiresTeam: false, blocked: false });
		expect(await readFile(join(daemon.workspace, "SOUL.md"), "utf8")).toContain(soulMarker);
		expect(existsSync(join(daemon.workspace, "agents/default"))).toBe(false);
		expect(await readFile(join(daemon.workspace, "AGENTS.md"), "utf8")).toContain("Personal instructions");
		const local = await request(daemon.origin, "/api/memories?limit=100");
		expect(local.status).toBe(200);
		expect(bodyText(local)).toContain(memoryMarker);
		expect(bodyText(local)).toContain("quokkaWindow");
		const after = evidenceRows(daemon);
		for (const table of Object.keys(before)) {
			const afterRows = after[table] ?? [];
			for (const row of before[table] ?? []) expect(afterRows).toContainEqual(row);
		}
		expect(compartmentCount(daemon, "memories")).toBe(0);
		expect((await request(daemon.origin, "/api/memories", { bearer: harness.bearer })).status).not.toBe(500);
		const second = await socketRequest(daemon, "/api/org/convert");
		expect(record(record(second.body).conversion).phase).toBe("reverted");
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("an interrupted conversion resumes from every phase", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const snapshot = join(daemon.root, "manual-snapshot");
		const copy = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
		await mkdir(join(snapshot, "data"), { recursive: true });
		copy.exec(`VACUUM INTO '${join(snapshot, "data/signet.db").replaceAll("'", "''")}'`);
		copy.close();
		await writeFile(join(snapshot, "agent.yaml"), "version: 1\n");
		await writeFile(join(snapshot, "workspace-layout.json"), JSON.stringify({ version: 2 }));

		const prepared = record((await socketRequest(daemon, "/api/org/convert/prepare", "POST", { snapshot })).body);
		expect(prepared.phase).toBe("prepared");
		await daemon.restart();
		const reprepared = record((await socketRequest(daemon, "/api/org/convert/prepare", "POST", { snapshot })).body);
		expect(reprepared.jobId).not.toBe(prepared.jobId);
		const committed = await socketRequest(daemon, `/api/org/convert/${String(reprepared.jobId)}/commit`, "POST", {
			setupToken: reprepared.setupToken,
			organizationName: "Resume Co",
			admin: { username: "alice", displayName: "Alice", password: "correct horse battery staple quokka" },
			harnesses: [{ registryKey: "claude-code", harness: "claude-code", agentId: "default" }],
		});
		expect(committed.status, bodyText(committed)).toBe(200);
		await daemon.restart();
		const pending = record(record((await socketRequest(daemon, "/api/org/convert")).body).conversion);
		expect(pending.phase).toBe("committed");
		expect(record((await request(daemon.origin, "/health")).body).organizationMode).toMatchObject({ blocked: false });
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(200);

		const resumed = await convert(daemon);
		expect(resumed.code, resumed.stderr).toBe(0);
		await daemon.restart();
		const done = await waitConverted(daemon);
		expect(done.phase).toBe("complete");
		const keys = record(committed.body).keys;
		expect(Array.isArray(keys)).toBe(true);
		const orphan = Array.isArray(keys) ? String(record(keys[0]).secret) : "";
		expect((await request(daemon.origin, "/api/memories?limit=1", { bearer: orphan })).status).toBe(401);
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("a conversion interrupted after credentials are stored resumes to cutover", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const snapshot = join(daemon.root, "manual-snapshot");
		await mkdir(join(snapshot, "data"), { recursive: true });
		const copy = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
		copy.exec(`VACUUM INTO '${join(snapshot, "data/signet.db").replaceAll("'", "''")}'`);
		copy.close();
		await writeFile(join(snapshot, "agent.yaml"), "version: 1\n");
		await writeFile(join(snapshot, "workspace-layout.json"), JSON.stringify({ version: 2 }));
		const prepared = record((await socketRequest(daemon, "/api/org/convert/prepare", "POST", { snapshot })).body);
		const committed = await socketRequest(daemon, `/api/org/convert/${String(prepared.jobId)}/commit`, "POST", {
			setupToken: prepared.setupToken,
			organizationName: "Stored Co",
			admin: { username: "alice", displayName: "Alice", password: "correct horse battery staple quokka" },
			harnesses: [{ registryKey: "codex", harness: "codex", agentId: "default" }],
		});
		const keys = record(committed.body).keys;
		const kept = Array.isArray(keys) ? record(keys[0]) : {};
		const ack = await socketRequest(daemon, `/api/org/convert/${String(prepared.jobId)}/ack`, "POST", {
			keyIds: [kept.keyId],
			sessionStored: true,
		});
		expect(record(ack.body)).toMatchObject({ phase: "credentials_stored", revoked: [] });
		await daemon.restart();
		const pending = record(record((await socketRequest(daemon, "/api/org/convert")).body).conversion);
		expect(pending.phase).toBe("credentials_stored");
		const resumed = await convert(daemon);
		expect(resumed.code, resumed.stderr).toBe(0);
		await daemon.restart();
		await waitConverted(daemon);
		const harness = { bearer: String(kept.secret) };
		expect((await request(daemon.origin, "/api/memories?limit=1", harness)).status).toBe(200);
		expect(await readFile(join(daemon.workspace, "agents/default/SOUL.md"), "utf8")).toContain(soulMarker);
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("a live turn still queued at conversion commits as the claimant's evidence after cutover", async () => {
	const daemon = await personalDaemon();
	try {
		const sessionKey = "queued-at-conversion";
		const jsonl = join(resolveWorkspaceLayout(daemon.workspace).transcripts, "claude-code", "transcript.jsonl");
		await mkdir(dirname(jsonl), { recursive: true });
		await mkdir(`${jsonl}.lock`);
		await writeFile(
			join(`${jsonl}.lock`, "owner.json"),
			JSON.stringify({ pid: process.pid, token: "held-by-test", created_at: new Date().toISOString() }),
		);
		const prompt = async (auth: { bearer?: string }, message: string) =>
			success(
				await request(daemon.origin, "/api/hooks/user-prompt-submit", auth, "POST", {
					agentId: "default",
					sessionKey,
					harness: "claude-code",
					userMessage: message,
					prompt: message,
				}),
				"prompt",
			);
		const queued = record(await prompt({}, "localQueuedTurnQuokka before conversion"));
		expect(queued.warnings).toBeUndefined();
		const pending = () => {
			const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
			try {
				return db
					.query(
						"SELECT status FROM transcript_capture_jobs WHERE session_key=? AND source_identity >= 'live-turns:' AND source_identity < 'live-turns;'",
					)
					.all(sessionKey);
			} finally {
				db.close();
			}
		};
		expect(pending()).toHaveLength(1);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		await daemon.restart();
		await waitConverted(daemon);
		const harness = { bearer: await connectorKey(daemon, "claude-code") };
		await prompt(harness, "claimantTurnQuokka after conversion");
		await rm(`${jsonl}.lock`, { recursive: true, force: true });
		const content = () => {
			const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
			try {
				const row = db
					.query<{ content: string; speaker_user_id: string | null }, [string]>(
						"SELECT content,speaker_user_id FROM session_transcripts WHERE agent_id='default' AND session_key=?",
					)
					.get(sessionKey);
				return row ?? { content: "", speaker_user_id: null };
			} finally {
				db.close();
			}
		};
		await until(
			async () => content().content.includes("claimantTurnQuokka"),
			"both turns committed after cutover",
			60_000,
		);
		const stored = content().content;
		expect(stored.indexOf("localQueuedTurnQuokka")).toBeGreaterThanOrEqual(0);
		expect(stored.indexOf("localQueuedTurnQuokka")).toBeLessThan(stored.indexOf("claimantTurnQuokka"));
		expect(stored).not.toContain("turn not captured");
		expect(pending()).toEqual([]);
	} finally {
		await daemon.dispose();
	}
}, 300_000);
