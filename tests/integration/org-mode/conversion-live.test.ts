import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import {
	assertOnceInOrder,
	storedTranscript,
	storedTranscripts,
} from "../../../platform/daemon/test-support/transcript-evidence";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import {
	bodyText,
	cli,
	connectorKey,
	convert,
	invite,
	login,
	manualSnapshot,
	memoryMarker,
	password,
	personalDaemon,
	seedPersonalWorkspace,
	socketRequest,
	waitConverted,
} from "./conversion-support";
import type { OrgDaemon } from "./daemon";
import { type Reply, record, request, success, until } from "./http";

async function mode(daemon: OrgDaemon): Promise<unknown> {
	return record((await request(daemon.origin, "/api/mode")).body).mode;
}

test("an unsupervised daemon converts and reverts in process without a restart", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const pid = record((await request(daemon.origin, "/health")).body).pid;
		const snapshot = await manualSnapshot(daemon);
		const prepared = record((await socketRequest(daemon, "/api/org/convert/prepare", "POST", { snapshot })).body);
		const jobId = String(prepared.jobId);
		const committed = await socketRequest(daemon, `/api/org/convert/${jobId}/commit`, "POST", {
			setupToken: prepared.setupToken,
			organizationName: "Live Co",
			admin: { username: "alice", displayName: "Alice", password },
			hostFeatures: ["sources.github"],
		});
		expect(committed.status, bodyText(committed)).toBe(200);
		const ack = await socketRequest(daemon, `/api/org/convert/${jobId}/ack`, "POST", {
			keyIds: [],
			sessionStored: true,
		});
		expect(ack.status, bodyText(ack)).toBe(200);
		const cutover = await socketRequest(daemon, `/api/org/convert/${jobId}/cutover`, "POST", {});
		expect(cutover.status, bodyText(cutover)).toBe(200);
		expect(record(cutover.body)).toMatchObject({ modeApplied: true, mode: "team" });
		expect(await mode(daemon)).toBe("team");
		const status = await waitConverted(daemon);
		expect(status).toMatchObject({ modeApplied: true, mode: "team", phase: "complete", revertAvailable: true });
		const alice = await login(daemon, "alice");
		const features = record(success(await request(daemon.origin, "/api/org/remote-features", alice), "features"));
		expect(JSON.stringify(features.features)).toContain('{"name":"sources.github","allowed":true}');
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(401);

		const reverted = await socketRequest(daemon, `/api/org/convert/${jobId}/revert`, "POST", {});
		expect(reverted.status, bodyText(reverted)).toBe(200);
		expect(record(reverted.body)).toMatchObject({ phase: "reverted", modeApplied: true, mode: "local" });
		expect(await mode(daemon)).toBe("local");
		const local = await request(daemon.origin, "/api/memories?limit=100");
		expect(local.status).toBe(200);
		expect(bodyText(local)).toContain(memoryMarker);
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toContain("mode: local");
		expect(record((await request(daemon.origin, "/health")).body).pid).toBe(pid);
		expect(record(record((await request(daemon.origin, "/health")).body).organizationMode)).toMatchObject({
			requiresTeam: false,
			blocked: false,
		});
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("conversion preserves evidence for a legacy-removed agent without recreating it", async () => {
	const daemon = await personalDaemon();
	try {
		const retired = ["retired-conversion-fixture", "organization"];
		for (const agentId of retired) {
			success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create agent");
			success(
				await request(daemon.origin, "/api/memory/remember", {}, "POST", {
					agentId,
					content: `Archived conversion fixture for ${agentId}.`,
				}),
				"remember",
			);
			success(await request(daemon.origin, `/api/agents/${agentId}`, {}, "DELETE"), "archive agent");
		}
		const snapshot = await manualSnapshot(daemon);
		const preparation = await socketRequest(daemon, "/api/org/convert/prepare", "POST", { snapshot });
		expect(preparation.status, bodyText(preparation)).toBe(200);
		const prepared = record(preparation.body);
		const committed = await socketRequest(daemon, `/api/org/convert/${String(prepared.jobId)}/commit`, "POST", {
			setupToken: prepared.setupToken,
			organizationName: "Retired Agent Fixture",
			admin: { username: "alice", displayName: "Alice", password },
		});
		expect(committed.status, bodyText(committed)).toBe(200);
		const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
		try {
			for (const agentId of retired) {
				expect(db.query("SELECT id FROM agents WHERE id=?").get(agentId)).toBeNull();
				expect(db.query("SELECT visibility FROM memories WHERE agent_id=?").all(agentId)).toEqual([
					{ visibility: "archived" },
				]);
			}
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 120_000);

function cookies(reply: Reply): string {
	return reply.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
}

test("the dashboard converts from a loopback browser, lands signed in and reverts", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const same = { origin: daemon.origin, "sec-fetch-site": "same-origin" };
		const issued = await request(daemon.origin, "/api/org/convert/browser", {}, "GET", undefined, {
			"sec-fetch-site": "same-origin",
		});
		expect(issued.status, bodyText(issued)).toBe(200);
		const csrf = String(record(issued.body).csrf);
		const jar = cookies(issued);
		const browser = { ...same, cookie: jar, "x-signet-convert-csrf": csrf };

		for (const [label, headers] of [
			["foreign origin", { ...browser, origin: "http://evil.example", "sec-fetch-site": "cross-site" }],
			["missing token", same],
			["forwarded", { ...browser, "x-forwarded-for": "203.0.113.9" }],
			["mismatched token", { ...browser, "x-signet-convert-csrf": "wrong" }],
		] as const) {
			const refused = await request(daemon.origin, "/api/org/convert/prepare", {}, "POST", {}, headers);
			expect(refused.status, label).toBe(403);
		}
		const rebinding = await request(daemon.origin, "/api/org/convert/browser", {}, "GET", undefined, {
			"sec-fetch-site": "same-origin",
			host: "rebound.example",
		});
		expect(rebinding.status).toBe(403);
		const rebound = await request(
			daemon.origin,
			"/api/org/convert/prepare",
			{},
			"POST",
			{},
			{
				...browser,
				host: "rebound.example",
				origin: "http://rebound.example",
			},
		);
		expect(rebound.status).toBe(403);

		const prepared = await request(daemon.origin, "/api/org/convert/prepare", {}, "POST", {}, browser);
		expect(prepared.status, bodyText(prepared)).toBe(200);
		const preparedBody = record(prepared.body);
		expect(String(preparedBody.snapshot)).toContain(join(".signet", "backups"));
		expect(existsSync(join(String(preparedBody.snapshot), "agent.yaml"))).toBe(true);
		const jobId = String(preparedBody.jobId);
		const commit = (admin: Record<string, string>) =>
			request(
				daemon.origin,
				`/api/org/convert/${jobId}/commit`,
				{},
				"POST",
				{ setupToken: preparedBody.setupToken, organizationName: "Browser Co", admin },
				browser,
			);
		const invalid = await commit({ username: "Alice Smith", displayName: "Alice", password });
		expect(invalid.status).toBe(400);
		const committed = await commit({ username: "alice", displayName: "Alice Smith", password });
		expect(committed.status, bodyText(committed)).toBe(200);
		expect(record(committed.body)).toMatchObject({ mode: "team", modeApplied: true, client: "browser" });
		expect(bodyText(committed)).not.toContain("accessToken");
		expect(cookies(committed)).toMatch(/^signet_session_[0-9a-f]{16}=[^;]+; signet_csrf_[0-9a-f]{16}=/);
		expect(committed.headers.get("x-signet-csrf-cookie")).toMatch(/^signet_csrf_[0-9a-f]{16}$/);
		const session = { cookie: cookies(committed), csrf: String(record(committed.body).csrf) };
		const whoami = record(success(await request(daemon.origin, "/api/auth/whoami", session), "whoami"));
		expect(record(whoami.user)).toMatchObject({ username: "alice", displayName: "Alice Smith", role: "admin" });
		const signedIn = { ...session, cookie: `${session.cookie}; ${jar}` };
		const status = await request(daemon.origin, `/api/org/convert/${jobId}`, signedIn, "GET", undefined, same);
		expect(status.status, bodyText(status)).toBe(200);
		const anonymous = await request(daemon.origin, `/api/org/convert/${jobId}`, {}, "GET", undefined, same);
		expect(anonymous.status).toBe(401);
		await waitConverted(daemon);
		const reverted = await request(daemon.origin, `/api/org/convert/${jobId}/revert`, signedIn, "POST", {}, same);
		expect(reverted.status, bodyText(reverted)).toBe(200);
		expect(record(reverted.body)).toMatchObject({ phase: "reverted", mode: "local", modeApplied: true });
		expect(await mode(daemon)).toBe("local");
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("the converting administrator reads conversion status and retries labeling over MCP", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		const harness = { bearer: await connectorKey(daemon, "claude-code") };
		const call = (name: string, args: Record<string, unknown>) =>
			request(daemon.origin, "/mcp", harness, "POST", {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			});
		const text = (reply: Reply) => {
			const content = record(record(reply.body).result).content;
			return Array.isArray(content) ? String(record(content[0]).text) : "";
		};
		const status = await call("signet_org_conversion_status", {});
		expect(status.status, bodyText(status)).toBe(200);
		expect(record(JSON.parse(text(status)).conversion)).toMatchObject({
			phase: "complete",
			modeApplied: true,
			revertAvailable: true,
		});
		const jobId = String(record(record((await socketRequest(daemon, "/api/org/convert")).body).conversion).jobId);
		const retried = await call("signet_org_conversion_retry", { jobId });
		expect(text(retried)).toContain("Conversion is complete");
		const alice = await login(daemon, "alice");
		const bob = await invite(daemon, alice, "bob", "admin");
		const outsider = await request(daemon.origin, "/api/org/convert", bob);
		expect(outsider.status).toBe(403);
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("turns in the same sessions keep landing across convert, revert and convert again", async () => {
	const daemon = await personalDaemon();
	const database = resolveWorkspaceLayout(daemon.workspace).database;
	const inDb = <T>(read: (db: Database) => T): T => {
		const db = new Database(database, { readonly: true });
		try {
			return read(db);
		} finally {
			db.close();
		}
	};
	const query = <T>(sql: string, ...args: string[]): T[] => inDb((db) => db.query(sql).all(...args) as T[]);
	const sessions = [
		["default", "personal-session"],
		["default", "second-session"],
	] as const;
	const sent: string[] = [];
	const prompt = async (phase: string, credential: { bearer?: string }) => {
		for (const [agentId, sessionKey] of sessions) {
			const userMessage = `R16 ${phase} turn in ${sessionKey}`;
			const reply = await request(daemon.origin, "/api/hooks/user-prompt-submit", credential, "POST", {
				agentId,
				sessionKey,
				harness: "claude-code",
				userMessage,
			});
			expect(reply.status, bodyText(reply)).toBe(200);
			expect(record(reply.body).captured).toBeUndefined();
			sent.push(userMessage);
		}
		await until(
			async () =>
				query<{ n: number }>(
					"SELECT count(*) AS n FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%' AND status IN ('pending','deferred','processing','failed')",
				)[0]?.n === 0,
			`${phase} turns drain`,
			60_000,
		);
		expect(
			query("SELECT status, error FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%'"),
		).toEqual([]);
		for (const [agentId, sessionKey] of sessions) {
			const content = inDb((db) => storedTranscript(db, "agent_id = ? AND session_key = ?", agentId, sessionKey)) ?? "";
			assertOnceInOrder(
				content,
				sent.filter((entry) => entry.endsWith(sessionKey)),
			);
		}
	};
	const speakers = () =>
		query<{ speaker: string | null }>(
			"SELECT DISTINCT speaker_user_id AS speaker FROM session_transcripts WHERE session_key IN ('personal-session','second-session')",
		).map((row) => row.speaker);
	const claimant = (username: string) =>
		query<{ id: string }>("SELECT id FROM users WHERE username = ?", username)[0]?.id ?? null;
	try {
		await seedPersonalWorkspace(daemon);
		await prompt("local", {});

		const first = await convert(daemon);
		expect(first.code, first.stderr).toBe(0);
		await waitConverted(daemon);
		await prompt("first organization", { bearer: await connectorKey(daemon, "claude-code") });
		expect(speakers()).toEqual([claimant("alice")]);

		const reverted = await cli(daemon, ["org", "convert", "--revert", "--json"]);
		expect(reverted.code, reverted.stderr).toBe(0);
		expect(await mode(daemon)).toBe("local");
		expect(speakers()).toEqual([null]);
		await prompt("reverted local", {});
		expect(speakers()).toEqual([null]);

		const second = await cli(
			daemon,
			[
				"org",
				"convert",
				"--username",
				"carol",
				"--display-name",
				"Carol",
				"--org-name",
				"Carol Co",
				"--password-stdin",
				"--harness",
				"claude-code",
				"--backup-root",
				join(daemon.root, "backups-again"),
				"--json",
				"--non-interactive",
			],
			password,
		);
		expect(second.code, second.stderr).toBe(0);
		await waitConverted(daemon);
		await prompt("second organization", { bearer: await connectorKey(daemon, "claude-code") });
		expect(speakers()).toEqual([claimant("carol")]);
		await daemon.restart();
		for (const [agentId, sessionKey] of sessions)
			assertOnceInOrder(
				inDb((db) => storedTranscript(db, "agent_id = ? AND session_key = ?", agentId, sessionKey)) ?? "",
				sent.filter((entry) => entry.endsWith(sessionKey)),
			);
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 900_000);

function heldTurn(origin: string, bearer: string, body: Record<string, unknown>) {
	const url = new URL("/api/hooks/user-prompt-submit", origin);
	const payload = JSON.stringify(body);
	const split = Math.floor(payload.length / 2);
	let finish = () => {};
	const reply = new Promise<{ status: number; body: string }>((resolve, reject) => {
		const outgoing = httpRequest(
			{
				host: url.hostname,
				port: url.port,
				path: url.pathname,
				method: "POST",
				headers: {
					authorization: `Bearer ${bearer}`,
					"content-type": "application/json",
					"transfer-encoding": "chunked",
				},
			},
			(incoming) => {
				let text = "";
				incoming.setEncoding("utf8");
				incoming.on("data", (chunk: string) => {
					text += chunk;
				});
				incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, body: text }));
			},
		);
		outgoing.on("error", reject);
		outgoing.write(payload.slice(0, split));
		finish = () => outgoing.end(payload.slice(split));
	});
	return { reply, finish: () => finish() };
}

test("a turn admitted under the organization just before revert lands, and the session stays usable locally", async () => {
	const daemon = await personalDaemon();
	const database = resolveWorkspaceLayout(daemon.workspace).database;
	const inDb = <T>(read: (db: Database) => T): T => {
		const db = new Database(database, { readonly: true });
		try {
			return read(db);
		} finally {
			db.close();
		}
	};
	const query = <T>(sql: string, ...args: string[]): T[] => inDb((db) => db.query(sql).all(...args) as T[]);
	const drained = () =>
		until(
			async () =>
				query<{ n: number }>(
					"SELECT count(*) AS n FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%' AND status IN ('pending','deferred','processing','failed')",
				)[0]?.n === 0,
			"live turns drain",
			60_000,
		);
	try {
		await seedPersonalWorkspace(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		const status = await waitConverted(daemon);
		const bearer = await connectorKey(daemon, "claude-code");
		const turn = { agentId: "default", sessionKey: "seam-session", harness: "claude-code" };
		const held = heldTurn(daemon.origin, bearer, { ...turn, userMessage: "R17 seam turn admitted before the switch" });
		await Bun.sleep(200);
		let settled = false;
		const revert = socketRequest(daemon, `/api/org/convert/${String(status.jobId)}/revert`, "POST", {}).finally(() => {
			settled = true;
		});
		await until(
			async () =>
				record(record((await socketRequest(daemon, "/api/org/convert")).body).conversion).phase === "reverting",
			"revert begins",
			60_000,
		);
		await Bun.sleep(1500);
		expect(settled).toBe(false);
		const during = request(daemon.origin, "/api/hooks/user-prompt-submit", { bearer }, "POST", {
			...turn,
			userMessage: "R17 seam turn sent during the switch",
		});
		held.finish();
		const admitted = await held.reply;
		expect(admitted.status, admitted.body).toBe(200);
		const reverted = await revert;
		expect(reverted.status, bodyText(reverted)).toBe(200);
		const switched = await during;
		expect(switched.status, bodyText(switched)).toBe(200);
		expect(await mode(daemon)).toBe("local");
		const after = await request(daemon.origin, "/api/hooks/user-prompt-submit", {}, "POST", {
			...turn,
			userMessage: "R17 seam turn sent locally after the switch",
		});
		expect(after.status, bodyText(after)).toBe(200);
		await drained();
		expect(
			query("SELECT status, error FROM transcript_capture_jobs WHERE source_identity LIKE 'live-turns:%'"),
		).toEqual([]);
		await daemon.restart();
		const rows = inDb((db) => storedTranscripts(db, "agent_id='default' AND session_key='seam-session'"));
		expect(rows.map((row) => row.speaker_user_id)).toEqual([null]);
		const content = rows[0]?.content ?? "";
		assertOnceInOrder(content, [
			"R17 seam turn admitted before the switch",
			"R17 seam turn sent during the switch",
			"R17 seam turn sent locally after the switch",
		]);
		expect(content).not.toContain("turn not captured");
		expect(query("SELECT count(*) AS n FROM session_transcripts WHERE speaker_user_id IS NOT NULL")).toEqual([
			{ n: 0 },
		]);
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);
