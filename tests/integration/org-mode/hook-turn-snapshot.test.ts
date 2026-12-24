import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { createHash } from "node:crypto";
import { test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { OrgDaemon } from "./daemon";
import { transitionTranscriptCaptureInTx } from "../../../platform/daemon/src/transcripts/capture/owner";
import { initDbAccessor, getDbAccessor, closeDbAccessor } from "../../../platform/daemon/src/db/owner/accessor";
import { Fixture, connector } from "./fixture";
import { record, request, success, text, until, type Credential, type Reply } from "./http";

const hash = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");
async function retryUnderPressure(deliver: () => Promise<Reply>): Promise<Reply> {
	const end = Date.now() + 30_000;
	while (true) {
		const reply = await deliver();
		if (reply.status !== 503 || Date.now() >= end) return reply;
		await Bun.sleep(100);
	}
}

async function snapshot(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	sessionKey: string,
	boundary: "turn" | "final",
	base: string,
	delta: string,
	harness = "codex",
) {
	const declared = await request(daemon.origin, "/api/hooks/session-end/uploads", credential, "POST", {
		agentId,
		sessionKey,
		harness,
		boundary,
		baseOffset: Buffer.byteLength(base),
		baseSha256: hash(base),
		totalBytes: Buffer.byteLength(delta),
		sha256: hash(delta),
	});
	if (declared.status === 409) return declared;
	const id = text(success(declared, "snapshot declaration").uploadId);
	if (delta.length) {
		const uploaded = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${id}`, {
			method: "PATCH",
			headers: {
				authorization: `Bearer ${credential.bearer}`,
				"content-type": "application/octet-stream",
				"upload-offset": "0",
				"upload-checksum": hash(delta),
			},
			body: delta,
		});
		assert.equal(uploaded.status, 200, await uploaded.text());
	}
	const deliver = () =>
		request(daemon.origin, "/api/hooks/session-end", credential, "POST", {
			agentId,
			sessionKey,
			harness,
			reason: boundary === "turn" ? "turn_snapshot" : "session_shutdown",
			transcriptUpload: { uploadId: id },
		});
	const [first, duplicate] = await Promise.all([retryUnderPressure(deliver), retryUnderPressure(deliver)]);
	assert.equal(duplicate.status, first.status);
	assert.deepEqual(duplicate.body, first.body);
	return first;
}

test("A21 turn snapshots append a checked base and a final boundary preserves complete evidence", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "incremental-snapshot";
		const first = "User: cerulean snapshot begins.\nAssistant: first answer.\n";
		const delta = "User: amber telescope continues.\nAssistant: second answer.";
		const a = success(
			await snapshot(daemon, user.connector, user.agentId, session, "turn", "", first),
			"first turn snapshot",
		);
		assert.equal(a.transcriptOffset, Buffer.byteLength(first));
		assert.equal(a.transcriptSha256, hash(first));
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			assert.deepEqual(
				db
					.prepare("SELECT closed,size_bytes FROM hook_transcript_heads WHERE agent_id = ? AND session_key = ?")
					.get(user.agentId, session),
				{ closed: 0, size_bytes: Buffer.byteLength(first) },
			);
		} finally {
			db.close();
		}

		const b = success(
			await snapshot(daemon, user.connector, user.agentId, session, "turn", first, delta),
			"delta turn snapshot",
		);
		assert.equal(b.transcriptOffset, Buffer.byteLength(first + delta));
		assert.equal(b.transcriptSha256, hash(first + delta));
		assert.equal(b.transcriptCaptureJobId, a.transcriptCaptureJobId);
		const mismatch = await snapshot(daemon, user.connector, user.agentId, session, "turn", "rewritten base", "tail");
		assert.equal(mismatch.status, 409);
		assert.equal(record(mismatch.body).reason, "transcript_base_mismatch");
		const final = success(
			await snapshot(daemon, user.connector, user.agentId, session, "final", first + delta, ""),
			"zero-delta final",
		);
		assert.equal(final.transcriptOffset, Buffer.byteLength(first + delta));
		assert.equal(final.transcriptCaptureJobId, a.transcriptCaptureJobId);
		await until(
			async () => {
				const response = await request(
					daemon.origin,
					`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
					user.session,
				);
				if (response.status === 200 && text(record(response.body).content).includes("amber telescope continues"))
					assert.equal(text(record(response.body).content), first + delta);
				return response.status === 200 && text(record(response.body).content) === first + delta;
			},
			"complete ordered incremental evidence",
			60_000,
		);
	} catch (error) {
		const diagnostic = `${daemon.stdout}\n${daemon.stderr}`
			.split("\n")
			.filter((line) => /Session end hook failed|Transcript capture|DB owner|Unknown.*request|Error:/.test(line))
			.join("\n")
			.replace(/[A-Za-z0-9_-]{24,}/g, "[REDACTED]");
		throw new Error(`${error instanceof Error ? error.message : String(error)}\n${diagnostic}`, { cause: error });
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 mismatch storms release every rejected reservation before full recovery", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		for (let i = 0; i < 10; i++) {
			const response = await snapshot(
				daemon,
				user.connector,
				user.agentId,
				`storm-${i}`,
				"turn",
				"missing base",
				"tail",
			);
			assert.equal(response.status, 409);
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				assert.deepEqual(
					db
						.prepare(
							"SELECT COUNT(*) AS count FROM hook_transcript_uploads WHERE storage_state IN ('uploading','sealed','purging')",
						)
						.get(),
					{ count: 0 },
				);
				assert.deepEqual(db.prepare("SELECT reserved_bytes FROM source_import_capacity").get(), { reserved_bytes: 0 });
			} finally {
				db.close();
			}
		}
		assert.equal(
			(await snapshot(daemon, user.connector, user.agentId, "recovery", "turn", "", "User: recovery\n")).status,
			200,
		);
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 rejects and discards uploads whose declared head changes before sealing", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		for (const boundary of ["turn", "final"] as const) {
			const session = `raced-${boundary}`;
			const base = "User: initial\nAssistant: first";
			success(await snapshot(daemon, user.connector, user.agentId, session, "turn", "", base), "initial raced head");
			const delta = "\nUser: stale tail";
			const declared = success(
				await request(daemon.origin, "/api/hooks/session-end/uploads", user.connector, "POST", {
					agentId: user.agentId,
					sessionKey: session,
					harness: "codex",
					boundary: "turn",
					baseOffset: Buffer.byteLength(base),
					baseSha256: hash(base),
					totalBytes: Buffer.byteLength(delta),
					sha256: hash(delta),
				}),
				"valid base declaration",
			);
			const id = text(declared.uploadId);
			const patch = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${id}`, {
				method: "PATCH",
				headers: {
					authorization: `Bearer ${user.connector.bearer}`,
					"content-type": "application/octet-stream",
					"upload-offset": "0",
					"upload-checksum": hash(delta),
				},
				body: delta,
			});
			assert.equal(patch.status, 200);
			success(
				await snapshot(
					daemon,
					user.connector,
					user.agentId,
					session,
					boundary,
					"",
					"User: advanced head\nAssistant: current",
				),
				"advance raced head",
			);
			for (let attempt = 0; attempt < 2; attempt++) {
				const rejected = await request(daemon.origin, "/api/hooks/session-end", user.connector, "POST", {
					agentId: user.agentId,
					sessionKey: session,
					harness: "codex",
					transcriptUpload: { uploadId: id },
				});
				assert.equal(rejected.status, 409);
				assert.equal(
					record(rejected.body).reason,
					boundary === "final" ? "session_closed" : "transcript_base_mismatch",
				);
			}
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_uploads WHERE id = ?").get(id), {
					count: 0,
				});
				assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks WHERE file_id = ?").get(id), {
					count: 0,
				});
			} finally {
				db.close();
			}
			if (boundary === "turn")
				success(
					await snapshot(daemon, user.connector, user.agentId, session, "turn", "", "User: immediate recovery"),
					"full snapshot recovery",
				);
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 rejects phantom bases at declaration without reserving capacity", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		for (let i = 0; i < 9; i++) {
			const response = await request(daemon.origin, "/api/hooks/session-end/uploads", user.connector, "POST", {
				agentId: user.agentId,
				sessionKey: `phantom-${i}`,
				harness: "codex",
				boundary: "turn",
				baseOffset: 250 * 1024 * 1024,
				baseSha256: hash("missing"),
				totalBytes: 0,
				sha256: hash(""),
			});
			assert.equal(response.status, 409);
			assert.equal(record(response.body).reason, "transcript_base_mismatch");
		}
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			assert.deepEqual(db.prepare("SELECT reserved_bytes FROM source_import_capacity").get(), { reserved_bytes: 0 });
			assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_uploads").get(), { count: 0 });
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 refuses late turns after the final evidence commits", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const content = "User: final evidence\nAssistant: preserved";
		success(
			await snapshot(daemon, user.connector, user.agentId, "closed-session", "final", "", content),
			"final snapshot",
		);
		await until(
			async () => {
				const response = await request(
					daemon.origin,
					`/api/sessions/closed-session/transcript?agent_id=${user.agentId}`,
					user.session,
				);
				return response.status === 200 && record(response.body).completedAt !== null;
			},
			"final evidence committed",
			60_000,
		);
		const late = await snapshot(daemon, user.connector, user.agentId, "closed-session", "turn", "", "User: late\n");
		assert.equal(late.status, 409);
		assert.equal(record(late.body).reason, "transcript_rewrite_on_closed_session");
		const response = await request(
			daemon.origin,
			`/api/sessions/closed-session/transcript?agent_id=${user.agentId}`,
			user.session,
		);
		assert.equal(record(response.body).content, content);
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 keeps a closed head closed against stale and replacement late turns", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const one = "User: one alpha\nAssistant: a\n",
			two = "User: two beta\nAssistant: b\n";
		success(await snapshot(daemon, user.connector, user.agentId, "late-turns", "turn", "", one), "first turn");
		success(await snapshot(daemon, user.connector, user.agentId, "late-turns", "final", one, two), "final");
		await until(
			async () => {
				const response = await request(
					daemon.origin,
					`/api/sessions/late-turns/transcript?agent_id=${user.agentId}`,
					user.session,
				);
				return response.status === 200 && record(response.body).completedAt !== null;
			},
			"final evidence committed",
			60_000,
		);
		for (const base of ["User: stale\n", ""]) {
			const late = await snapshot(
				daemon,
				user.connector,
				user.agentId,
				"late-turns",
				"turn",
				base,
				`${one}User: late rewrite\n`,
			);
			assert.equal(late.status, 409);
			assert.deepEqual(
				record(late.body),
				base
					? { error: "Transcript session closed", reason: "session_closed", retryable: false }
					: {
							error: "Transcript rewrite on closed session",
							reason: "transcript_rewrite_on_closed_session",
							retryable: false,
						},
			);
		}
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			assert.deepEqual(
				db
					.prepare("SELECT closed,size_bytes FROM hook_transcript_heads WHERE agent_id = ? AND session_key = ?")
					.get(user.agentId, "late-turns"),
				{ closed: 1, size_bytes: Buffer.byteLength(one + two) },
			);
			assert.deepEqual(
				db.prepare("SELECT COUNT(*) AS count FROM transcript_capture_jobs WHERE status = 'dead'").get(),
				{
					count: 0,
				},
			);
			assert.deepEqual(
				db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_uploads WHERE storage_state <> 'consumed'").get(),
				{ count: 0 },
			);
		} finally {
			db.close();
		}
		const response = await request(
			daemon.origin,
			`/api/sessions/late-turns/transcript?agent_id=${user.agentId}`,
			user.session,
		);
		assert.equal(record(response.body).content, (one + two).trimEnd());
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 resumed sessions append turns that extend a closed head", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const base = "User: before resume\nAssistant: first\n";
		success(await snapshot(daemon, user.connector, user.agentId, "resumed-final", "final", "", base), "final");
		await until(
			async () => {
				const response = await request(
					daemon.origin,
					`/api/sessions/resumed-final/transcript?agent_id=${user.agentId}`,
					user.session,
				);
				return response.status === 200 && record(response.body).completedAt !== null;
			},
			"final evidence committed",
			60_000,
		);
		const idle = success(
			await snapshot(daemon, user.connector, user.agentId, "resumed-idle", "turn", "", base),
			"idle turn",
		);
		await until(
			async () => {
				const status = await request(
					daemon.origin,
					`/api/hooks/transcript-capture/${text(idle.transcriptCaptureJobId)}?agentId=${user.agentId}`,
					user.connector,
				);
				return status.status === 200 && record(status.body).status === "completed";
			},
			"idle turn committed",
			60_000,
		);
		await daemon.stop();
		initDbAccessor(join(daemon.workspace, "data/signet.db"), { agentsDir: daemon.workspace });
		try {
			await getDbAccessor().withWriteTxAsync((db) =>
				transitionTranscriptCaptureInTx(db, {
					action: "settle",
					idleBefore: new Date(Date.now() + 1000).toISOString(),
				}),
			);
		} finally {
			await closeDbAccessor();
		}
		await daemon.start();
		const delta = "User: after resume\nAssistant: second\n";
		for (const [session, prior, next] of [
			["resumed-final", base, delta],
			["resumed-idle", base, delta],
			["resumed-final", base + delta, "User: third\n"],
			["resumed-idle", base + delta, "User: third\n"],
		] as const) {
			const resumed = success(
				await snapshot(daemon, user.connector, user.agentId, session, "turn", prior, next),
				`${session} resumed turn`,
			);
			assert.equal(resumed.transcriptOffset, Buffer.byteLength(prior + next));
			assert.equal(resumed.transcriptSha256, hash(prior + next));
			await until(
				async () => {
					const response = await request(
						daemon.origin,
						`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
						user.session,
					);
					return response.status === 200 && record(response.body).content === (prior + next).trimEnd();
				},
				`${session} resumed evidence`,
				60_000,
			);
		}
	} finally {
		await daemon.dispose();
	}
}, 240_000);

async function committed(daemon: OrgDaemon, credential: Credential, agentId: string, jobId: unknown, label: string) {
	await until(
		async () => {
			const status = await request(
				daemon.origin,
				`/api/hooks/transcript-capture/${text(jobId)}?agentId=${agentId}`,
				credential,
			);
			return status.status === 200 && record(status.body).status === "completed";
		},
		label,
		60_000,
	);
}

async function settleIdleHeads(daemon: OrgDaemon): Promise<void> {
	await daemon.stop();
	initDbAccessor(join(daemon.workspace, "data/signet.db"), { agentsDir: daemon.workspace });
	try {
		await getDbAccessor().withWriteTxAsync((db) =>
			transitionTranscriptCaptureInTx(db, {
				action: "settle",
				idleBefore: new Date(Date.now() + 1000).toISOString(),
			}),
		);
	} finally {
		await closeDbAccessor();
	}
	await daemon.start();
}

function headState(daemon: OrgDaemon, agentId: string, sessionKey: string) {
	const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
	try {
		return db
			.prepare("SELECT closed,size_bytes,sha256 FROM hook_transcript_heads WHERE agent_id = ? AND session_key = ?")
			.get(agentId, sessionKey);
	} finally {
		db.close();
	}
}

test("A21 resumed hidden-context sessions recover through a canonical full snapshot", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const hidden =
			'User: visible question\n<signet-memory source="x">RESUMECANARY411 recall</signet-memory>\nAssistant: visible answer\n';
		const delta = "User: after resume\nAssistant: resumed answer\n",
			third = "User: third turn\nAssistant: still here\n";
		const final = success(
			await snapshot(daemon, user.connector, user.agentId, "hidden-resumed-final", "final", "", hidden),
			"hidden final",
		);
		const idle = success(
			await snapshot(daemon, user.connector, user.agentId, "hidden-resumed-idle", "turn", "", hidden),
			"hidden idle turn",
		);
		await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "hidden final committed");
		await committed(daemon, user.connector, user.agentId, idle.transcriptCaptureJobId, "hidden idle committed");
		await settleIdleHeads(daemon);
		for (const session of ["hidden-resumed-final", "hidden-resumed-idle"]) {
			assert.deepEqual(record(headState(daemon, user.agentId, session)).closed, 1, `${session} closed`);
			const stored = await request(
				daemon.origin,
				`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
				user.session,
			);
			const canonical = text(record(stored.body).content);
			assert.doesNotMatch(canonical, /RESUMECANARY/);
			const exact = await snapshot(daemon, user.connector, user.agentId, session, "turn", hidden, delta);
			assert.equal(exact.status, 409);
			assert.equal(record(exact.body).reason, "transcript_base_mismatch");
			for (const [label, full] of [
				["first resumed turn", hidden + delta],
				["second resumed turn", hidden + delta + third],
			] as const) {
				const resumed = success(
					await snapshot(daemon, user.connector, user.agentId, session, "turn", "", full),
					`${session} ${label}`,
				);
				assert.equal(resumed.transcriptSha256, hash(full));
				await committed(daemon, user.connector, user.agentId, resumed.transcriptCaptureJobId, `${session} ${label}`);
				const response = await request(
					daemon.origin,
					`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
					user.session,
				);
				const content = text(record(response.body).content);
				assert(content.startsWith(canonical), `${session} ${label} keeps the closed evidence as its prefix`);
				assert.match(content, /User: after resume\nAssistant: resumed answer/);
				if (label === "second resumed turn") assert.match(content, /User: third turn\nAssistant: still here$/);
				assert.doesNotMatch(content, /RESUMECANARY/);
				assert.deepEqual(headState(daemon, user.agentId, session), {
					closed: 0,
					size_bytes: Buffer.byteLength(full),
					sha256: hash(full),
				});
			}
		}
	} finally {
		await daemon.dispose();
	}
}, 240_000);

test("A21 concurrent duplicate deliveries of a rejected snapshot all get its receipt", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "duplicate-rejected";
		const hidden =
			'User: visible question\n<signet-memory source="x">RESUMECANARY412 recall</signet-memory>\nAssistant: visible answer\n';
		const delta = "User: after resume\nAssistant: resumed answer\n";
		const final = success(
			await snapshot(daemon, user.connector, user.agentId, session, "final", "", hidden),
			"hidden final",
		);
		await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "hidden final committed");
		await settleIdleHeads(daemon);
		const replies = new Map<string, number>();
		for (let round = 0; round < 12; round++) {
			const declared = success(
				await request(daemon.origin, "/api/hooks/session-end/uploads", user.connector, "POST", {
					agentId: user.agentId,
					sessionKey: session,
					harness: "codex",
					boundary: "turn",
					baseOffset: Buffer.byteLength(hidden),
					baseSha256: hash(hidden),
					totalBytes: Buffer.byteLength(delta),
					sha256: hash(delta),
				}),
				"declare a mismatched base",
			);
			const id = text(declared.uploadId);
			const uploaded = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${id}`, {
				method: "PATCH",
				headers: {
					authorization: `Bearer ${user.connector.bearer}`,
					"content-type": "application/octet-stream",
					"upload-offset": "0",
					"upload-checksum": hash(delta),
				},
				body: delta,
			});
			assert.equal(uploaded.status, 200, await uploaded.text());
			const deliveries = await Promise.all(
				Array.from({ length: 4 }, () =>
					retryUnderPressure(() =>
						request(daemon.origin, "/api/hooks/session-end", user.connector, "POST", {
							agentId: user.agentId,
							sessionKey: session,
							harness: "codex",
							reason: "turn_snapshot",
							transcriptUpload: { uploadId: id },
						}),
					),
				),
			);
			for (const reply of deliveries) {
				const key = `${reply.status} ${JSON.stringify(reply.body)}`;
				replies.set(key, (replies.get(key) ?? 0) + 1);
			}
		}
		assert.deepEqual(Object.fromEntries(replies), {
			'409 {"error":"Transcript base mismatch","reason":"transcript_base_mismatch"}': 48,
		});
	} finally {
		await daemon.dispose();
	}
}, 240_000);

function claudeRecord(role: "user" | "assistant", content: string, turn = 0): string {
	const meta = {
		parentUuid: `parent-${turn}`,
		isSidechain: false,
		userType: "external",
		cwd: "/home/user/project",
		sessionId: "large-resumed-hidden",
		version: "2.1.0",
		gitBranch: "main",
		uuid: `uuid-${turn}-${role}`,
		timestamp: new Date(1_800_000_000_000 + turn * 1000).toISOString(),
	};
	if (role === "user") return `${JSON.stringify({ ...meta, type: "user", message: { role, content } })}\n`;
	const payload = `${turn} ${"p".repeat(1500)}`;
	return [
		{
			...meta,
			type: "assistant",
			requestId: `req-${turn}`,
			message: {
				id: `msg-${turn}`,
				type: "message",
				role,
				model: "claude-opus",
				content: [
					{ type: "text", text: content },
					{ type: "tool_use", id: `toolu-${turn}`, name: "Read", input: { file_path: "/x", content: payload } },
				],
				stop_reason: "tool_use",
				usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 90000 },
			},
		},
		{
			...meta,
			uuid: `uuid-${turn}-result`,
			type: "user",
			message: {
				role: "user",
				content: [{ tool_use_id: `toolu-${turn}`, type: "tool_result", content: [{ type: "text", text: payload }] }],
			},
			toolUseResult: { stdout: payload, stderr: "", interrupted: false },
		},
	]
		.map((record) => `${JSON.stringify(record)}\n`)
		.join("");
}

async function uploadLarge(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	sessionKey: string,
	harness: string,
	bytes: Buffer,
): Promise<string> {
	const id = text(
		success(
			await request(daemon.origin, "/api/hooks/session-end/uploads", credential, "POST", {
				agentId,
				harness,
				sessionKey,
				boundary: "turn",
				baseOffset: 0,
				baseSha256: hash(""),
				totalBytes: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			}),
			"large declaration",
		).uploadId,
	);
	for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
		const chunk = bytes.subarray(offset, offset + 1024 * 1024);
		const response = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${id}`, {
			method: "PATCH",
			headers: {
				authorization: `Bearer ${credential.bearer}`,
				"content-type": "application/octet-stream",
				"upload-offset": String(offset),
				"upload-checksum": createHash("sha256").update(chunk).digest("hex"),
			},
			body: chunk,
		});
		assert.equal(response.status, 200, await response.text());
	}
	return id;
}

function deliverUpload(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	sessionKey: string,
	harness: string,
	uploadId: string,
) {
	return request(daemon.origin, "/api/hooks/session-end", credential, "POST", {
		agentId,
		harness,
		sessionKey,
		reason: "turn_snapshot",
		transcriptUpload: { uploadId },
	});
}

function probeReads(daemon: OrgDaemon, credential: Credential, agentId: string, sessionKey: string) {
	const latencies: number[] = [];
	let stop = false;
	const probe = (async () => {
		while (!stop) {
			const started = performance.now();
			const response = await request(
				daemon.origin,
				`/api/sessions/${sessionKey}/transcript?agent_id=${agentId}`,
				credential,
			);
			latencies.push(performance.now() - started);
			assert.equal(response.status, 200);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	})();
	return async (): Promise<number> => {
		stop = true;
		await probe;
		assert(latencies.length >= 20, `only ${latencies.length} concurrent reads`);
		latencies.sort((a, b) => a - b);
		const p95 = latencies[Math.floor(latencies.length * 0.95)];
		assert(p95 !== undefined);
		return p95;
	};
}

function assertStagingReleased(daemon: OrgDaemon, agentId: string, sessionKey: string): void {
	const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
	try {
		assert.deepEqual(db.prepare("SELECT reserved_bytes FROM source_import_capacity").get(), { reserved_bytes: 0 });
		assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks").get(), { count: 0 });
		assert.deepEqual(
			db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_uploads WHERE storage_state <> 'consumed'").get(),
			{ count: 0 },
		);
		assert.deepEqual(
			db
				.prepare(
					"SELECT COUNT(*) AS count FROM transcript_capture_jobs WHERE agent_id = ? AND session_key = ? AND status <> 'completed'",
				)
				.get(agentId, sessionKey),
			{ count: 0 },
		);
	} finally {
		db.close();
	}
}

test("A21 50 MiB resumed hidden-context sessions extend finalized evidence", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "large-resumed-hidden",
			harness = "claude-code";
		const claude = (await connector(daemon, user.session, user.deviceId, user.agentId, harness)).credential;
		const original =
			claudeRecord("user", 'visible question <signet-memory source="x">RESUMECANARY412 recall</signet-memory>') +
			claudeRecord("assistant", "visible answer");
		const final = success(
			await snapshot(daemon, claude, user.agentId, session, "final", "", original, harness),
			"hidden final",
		);
		await committed(daemon, claude, user.agentId, final.transcriptCaptureJobId, "hidden final committed");
		const canonical = text(
			record(
				success(
					await request(daemon.origin, `/api/sessions/${session}/transcript?agent_id=${user.agentId}`, user.session),
					"finalized evidence",
				),
			).content,
		);
		assert.doesNotMatch(canonical, /RESUMECANARY/);
		const parts = [original];
		let size = Buffer.byteLength(original);
		for (let turn = 0; size < 50 * 1024 * 1024; turn++) {
			const line =
				claudeRecord(
					"user",
					`resumed ${turn}${turn % 97 ? "" : ' <signet-memory source="r">RESUMECANARY413</signet-memory>'}`,
					turn,
				) + claudeRecord("assistant", `answer ${turn}`, turn);
			parts.push(line);
			size += Buffer.byteLength(line);
		}
		parts.push(claudeRecord("user", "LASTRESUMEDTURN"));
		const bytes = Buffer.from(parts.join(""));
		const id = await uploadLarge(daemon, claude, user.agentId, session, harness, bytes);
		const stopProbe = probeReads(daemon, user.session, user.agentId, session);
		let delivered: Awaited<ReturnType<typeof deliverUpload>>[] = [];
		try {
			delivered = await Promise.all([
				deliverUpload(daemon, claude, user.agentId, session, harness, id),
				deliverUpload(daemon, claude, user.agentId, session, harness, id),
			]);
		} finally {
			const p95 = await stopProbe();
			assert(p95 < 50, `owner read p95 ${p95} ms`);
		}
		const [first, duplicate] = delivered;
		assert(first && duplicate);
		const accepted = success(first, "50 MiB resumed snapshot");
		assert.deepEqual(duplicate.body, first.body);
		assert.equal(accepted.transcriptSha256, createHash("sha256").update(bytes).digest("hex"));
		await committed(daemon, claude, user.agentId, accepted.transcriptCaptureJobId, "50 MiB resumed committed");
		const content = text(
			record(
				success(
					await request(daemon.origin, `/api/sessions/${session}/transcript?agent_id=${user.agentId}`, user.session),
					"appended evidence",
				),
			).content,
		);
		assert(content.startsWith(canonical), "finalized evidence stays the prefix");
		assert.match(content, /LASTRESUMEDTURN$/);
		assert.doesNotMatch(content, /RESUMECANARY/);
		assertStagingReleased(daemon, user.agentId, session);
	} finally {
		await daemon.dispose();
	}
}, 600_000);

test("A21 250 MiB rewrites of finalized evidence are refused without blocking owner reads", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "large-closed",
			original = "User: original q\nAssistant: original a\n";
		const final = success(
			await snapshot(daemon, user.connector, user.agentId, session, "final", "", original),
			"final",
		);
		await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "final committed");
		const rewritten = "User: original q\nAssistant: REWRITTEN a\n";
		const bytes = Buffer.alloc(250 * 1024 * 1024);
		bytes.write(rewritten);
		bytes.fill(Buffer.from(`User: ${"q".repeat(60)}\nAssistant: ${"a".repeat(60)}\n`), Buffer.byteLength(rewritten));
		const id = await uploadLarge(daemon, user.connector, user.agentId, session, "codex", bytes);
		const stopProbe = probeReads(daemon, user.session, user.agentId, session);
		try {
			const result = await deliverUpload(daemon, user.connector, user.agentId, session, "codex", id);
			assert.equal(result.status, 409, JSON.stringify(result.body));
			assert.equal(record(result.body).reason, "transcript_rewrite_on_closed_session");
			assert.equal(record(result.body).retryable, false);
			const replay = await deliverUpload(daemon, user.connector, user.agentId, session, "codex", id);
			assert.equal(replay.status, 409);
			assert.deepEqual(replay.body, result.body);
			await new Promise((resolve) => setTimeout(resolve, 250));
		} finally {
			const p95 = await stopProbe();
			assert(p95 < 50, `owner read p95 ${p95} ms`);
		}
		assert.equal(
			text(
				record(
					success(
						await request(daemon.origin, `/api/sessions/${session}/transcript?agent_id=${user.agentId}`, user.session),
						"retained evidence",
					),
				).content,
			),
			original.trim(),
		);
		assertStagingReleased(daemon, user.agentId, session);
	} finally {
		await daemon.dispose();
	}
}, 600_000);

function readLatencies(daemon: OrgDaemon, credential: Credential, agentId: string, sessionKey: string) {
	const latencies: number[] = [];
	let stop = false;
	const probe = (async () => {
		while (!stop) {
			const started = performance.now();
			const response = await request(
				daemon.origin,
				`/api/sessions/${sessionKey}/transcript?agent_id=${agentId}`,
				credential,
			);
			latencies.push(performance.now() - started);
			assert.equal(response.status, 200);
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	})();
	return async () => {
		stop = true;
		await probe;
		latencies.sort((a, b) => a - b);
		const at = (fraction: number) => Math.round(latencies[Math.floor(latencies.length * fraction)] ?? 0);
		return { reads: latencies.length, p50: at(0.5), p95: at(0.95), max: at(0.9999) };
	};
}

async function deliverPatiently(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	sessionKey: string,
	uploadId: string,
): Promise<Awaited<ReturnType<typeof request>>> {
	const response = await fetch(`${daemon.origin}/api/hooks/session-end`, {
		method: "POST",
		headers: { authorization: `Bearer ${text(credential.bearer)}`, "content-type": "application/json" },
		body: JSON.stringify({
			agentId,
			harness: "codex",
			sessionKey,
			reason: "turn_snapshot",
			transcriptUpload: { uploadId },
		}),
		signal: AbortSignal.timeout(600_000),
	});
	return { status: response.status, body: await response.json(), headers: response.headers };
}

async function finalizedRewrite(daemon: OrgDaemon, user: { connector: Credential; agentId: string }, session: string) {
	const final = success(
		await snapshot(
			daemon,
			user.connector,
			user.agentId,
			session,
			"final",
			"",
			"User: original q\nAssistant: original a\n",
		),
		"final",
	);
	await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "final committed");
	return Buffer.from("User: original q\nAssistant: REWRITTEN a\n");
}

function assertRefusedRewrite(result: Awaited<ReturnType<typeof request>>, label: string): void {
	assert.equal(result.status, 409, `${label}: ${JSON.stringify(result.body)}`);
	assert.equal(record(result.body).reason, "transcript_rewrite_on_closed_session");
	assert.equal(record(result.body).retryable, false);
}

test("A21 a 250 MiB worst-case comparison of finalized evidence runs to a verdict", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "large-worst-case";
		const head = await finalizedRewrite(daemon, user, session);
		const bytes = Buffer.alloc(250 * 1024 * 1024, "<\n");
		head.copy(bytes);
		const id = await uploadLarge(daemon, user.connector, user.agentId, session, "codex", bytes);
		const stopProbe = readLatencies(daemon, user.session, user.agentId, session);
		const started = performance.now();
		let result: Awaited<ReturnType<typeof request>>;
		try {
			result = await deliverPatiently(daemon, user.connector, user.agentId, session, id);
		} finally {
			console.log("250 MiB worst-case comparison reads", JSON.stringify(await stopProbe()));
		}
		console.log("250 MiB worst-case comparison ms", Math.round(performance.now() - started));
		assertRefusedRewrite(result, "250 MiB worst-case comparison");
		const replay = await deliverPatiently(daemon, user.connector, user.agentId, session, id);
		assert.deepEqual(replay.body, result.body);
		assertStagingReleased(daemon, user.agentId, session);
	} finally {
		await daemon.dispose();
	}
}, 900_000);

test("A21 four concurrent 100 MiB comparisons all run to a verdict", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon);
		const users = ["alice", "bob", "carol", "cora"].map((name) => fixture.user(name));
		const ids: string[] = [];
		for (const [index, user] of users.entries()) {
			const session = `concurrent-${index}`;
			const head = await finalizedRewrite(daemon, user, session);
			const bytes = Buffer.alloc(100 * 1024 * 1024, "<\n");
			head.copy(bytes);
			ids.push(await uploadLarge(daemon, user.connector, user.agentId, session, "codex", bytes));
		}
		const reader = users[0];
		assert(reader);
		const stopProbe = readLatencies(daemon, reader.session, reader.agentId, "concurrent-0");
		const started = performance.now();
		let results: Awaited<ReturnType<typeof request>>[] = [];
		try {
			results = await Promise.all(
				users.map((user, index) =>
					deliverPatiently(daemon, user.connector, user.agentId, `concurrent-${index}`, ids[index] ?? ""),
				),
			);
		} finally {
			console.log("4x100 MiB comparison reads", JSON.stringify(await stopProbe()));
		}
		console.log("4x100 MiB comparison ms", Math.round(performance.now() - started));
		for (const [index, result] of results.entries()) assertRefusedRewrite(result, `100 MiB comparison ${index}`);
		for (const [index, user] of users.entries()) assertStagingReleased(daemon, user.agentId, `concurrent-${index}`);
	} finally {
		await daemon.dispose();
	}
}, 900_000);

test("A21 a full snapshot cannot silently rewrite headless completed evidence", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "headless-completed",
			original = "User: original q\nAssistant: original a\n";
		const final = success(
			await snapshot(daemon, user.connector, user.agentId, session, "final", "", original),
			"final",
		);
		await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "final committed");
		await daemon.stop();
		const db = new Database(join(daemon.workspace, "data/signet.db"));
		try {
			db.prepare("DELETE FROM hook_transcript_heads WHERE agent_id = ? AND session_key = ?").run(user.agentId, session);
		} finally {
			db.close();
		}
		await daemon.start();
		const rewritten = await snapshot(
			daemon,
			user.connector,
			user.agentId,
			session,
			"final",
			"",
			"User: REWRITTEN q\nAssistant: other\n",
		);
		assert.equal(rewritten.status, 409, JSON.stringify(rewritten.body));
		assert.equal(record(rewritten.body).reason, "transcript_rewrite_on_closed_session");
		assert.equal(record(rewritten.body).retryable, false);
		const stored = async () =>
			text(
				record(
					success(
						await request(daemon.origin, `/api/sessions/${session}/transcript?agent_id=${user.agentId}`, user.session),
						"stored evidence",
					),
				).content,
			);
		assert.equal(await stored(), original.trim());
		const extended = success(
			await snapshot(
				daemon,
				user.connector,
				user.agentId,
				session,
				"final",
				"",
				`${original}User: later q\nAssistant: later a\n`,
			),
			"extending final",
		);
		await committed(daemon, user.connector, user.agentId, extended.transcriptCaptureJobId, "extension committed");
		assert.match(await stored(), /later a$/);
	} finally {
		await daemon.dispose();
	}
}, 600_000);

test("A21 a restart during a large comparison neither stalls nor leaks staging", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "large-restart",
			original = "User: original q\nAssistant: original a\n";
		const final = success(
			await snapshot(daemon, user.connector, user.agentId, session, "final", "", original),
			"final",
		);
		await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "final committed");
		const rewritten = "User: original q\nAssistant: REWRITTEN a\n";
		const bytes = Buffer.alloc(250 * 1024 * 1024);
		bytes.write(rewritten);
		bytes.fill(Buffer.from(`User: ${"q".repeat(60)}\nAssistant: ${"a".repeat(60)}\n`), Buffer.byteLength(rewritten));
		const id = await uploadLarge(daemon, user.connector, user.agentId, session, "codex", bytes);
		const interrupted = deliverUpload(daemon, user.connector, user.agentId, session, "codex", id).then(
			(response) => response.status,
			() => "aborted",
		);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		const started = performance.now();
		await daemon.restart();
		assert(performance.now() - started < 20_000, "restart stalled behind the comparison");
		assert.notEqual(await interrupted, 200);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			assert.deepEqual(
				db
					.prepare(
						"SELECT COUNT(*) AS count FROM transcript_capture_jobs WHERE agent_id = ? AND session_key = ? AND status <> 'completed'",
					)
					.get(user.agentId, session),
				{ count: 0 },
			);
		} finally {
			db.close();
		}
		const refused = await deliverUpload(daemon, user.connector, user.agentId, session, "codex", id);
		assert.equal(refused.status, 409, JSON.stringify(refused.body));
		assert.equal(record(refused.body).reason, "transcript_rewrite_on_closed_session");
		assertStagingReleased(daemon, user.agentId, session);
	} finally {
		await daemon.dispose();
	}
}, 600_000);

for (const [phase, delayMs] of [
	["sealing", 200],
	["comparing", 1500],
] as const)
	test(`A21 a restart under CPU and owner contention while ${phase} stops without SIGKILL`, async () => {
		const daemon = await OrgDaemon.create();
		try {
			const fixture = await Fixture.createIdentity(daemon),
				user = fixture.user("alice");
			const session = `large-restart-${phase}`,
				original = "User: original q\nAssistant: original a\n";
			const final = success(
				await snapshot(daemon, user.connector, user.agentId, session, "final", "", original),
				"final",
			);
			await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "final committed");
			const rewritten = "User: original q\nAssistant: REWRITTEN a\n";
			const bytes = Buffer.alloc(250 * 1024 * 1024);
			bytes.write(rewritten);
			bytes.fill(Buffer.from(`User: ${"q".repeat(60)}\nAssistant: ${"a".repeat(60)}\n`), Buffer.byteLength(rewritten));
			const id = await uploadLarge(daemon, user.connector, user.agentId, session, "codex", bytes);
			const burners = Array.from({ length: Math.max(2, availableParallelism()) }, () =>
				Bun.spawn(["sh", "-c", "while :; do :; done"], { stdout: "ignore", stderr: "ignore" }),
			);
			let flooding = true;
			const flood = Array.from({ length: 24 }, async () => {
				while (flooding) {
					await request(
						daemon.origin,
						`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
						user.session,
					).catch(() => undefined);
				}
			});
			const started = performance.now();
			let interrupted: Promise<number | string> = Promise.resolve("not started");
			try {
				interrupted = deliverUpload(daemon, user.connector, user.agentId, session, "codex", id).then(
					(response) => response.status,
					() => "aborted",
				);
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				await daemon.stop();
			} finally {
				flooding = false;
				for (const burner of burners) burner.kill("SIGKILL");
				await Promise.all([...burners.map((burner) => burner.exited), ...flood]);
			}
			await daemon.start();
			assert(performance.now() - started < 20_000, "restart stalled behind the comparison");
			assert.notEqual(await interrupted, 200);
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				assert.deepEqual(
					db
						.prepare(
							"SELECT COUNT(*) AS count FROM transcript_capture_jobs WHERE agent_id = ? AND session_key = ? AND status <> 'completed'",
						)
						.get(user.agentId, session),
					{ count: 0 },
				);
			} finally {
				db.close();
			}
			const refused = await deliverUpload(daemon, user.connector, user.agentId, session, "codex", id);
			assert.equal(refused.status, 409, JSON.stringify(refused.body));
			assert.equal(record(refused.body).reason, "transcript_rewrite_on_closed_session");
			assertStagingReleased(daemon, user.agentId, session);
		} catch (error) {
			const tail = `${daemon.stdout}\n${daemon.stderr}`.split("\n").slice(-60).join("\n");
			throw new Error(`${error instanceof Error ? error.message : String(error)}\n${tail}`, { cause: error });
		} finally {
			await daemon.dispose();
		}
	}, 600_000);

test("A21 finalized history stays append-only after resume and restart", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "ever-finalized",
			original = "User: original q\nAssistant: original a\n";
		const final = success(
			await snapshot(daemon, user.connector, user.agentId, session, "final", "", original),
			"final",
		);
		await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "final committed");
		const extension = success(
			await snapshot(daemon, user.connector, user.agentId, session, "turn", "", original + "User: extra\n"),
			"extension",
		);
		await committed(daemon, user.connector, user.agentId, extension.transcriptCaptureJobId, "extension committed");
		await daemon.restart();
		for (const boundary of ["turn", "final"] as const) {
			const rewrite = await snapshot(daemon, user.connector, user.agentId, session, boundary, "", "User: REWRITTEN\n");
			assert.equal(rewrite.status, 409);
			assert.equal(record(rewrite.body).reason, "transcript_rewrite_on_closed_session");
		}
		const evidence = success(
			await request(daemon.origin, `/api/sessions/${session}/transcript?agent_id=${user.agentId}`, user.session),
			"retained evidence",
		);
		assert.equal(evidence.content, (original + "User: extra\n").trim());
		assert.equal(evidence.completedAt, null);
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 refuses full snapshots that rewrite closed-session evidence", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const hidden =
			'User: kept question\n<signet-memory source="x">REWRITECANARY512 recall</signet-memory>\nAssistant: kept answer\n';
		const session = "closed-rewrite";
		const final = success(
			await snapshot(daemon, user.connector, user.agentId, session, "final", "", hidden),
			"closed final",
		);
		await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "closed final committed");
		const before = await request(
			daemon.origin,
			`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
			user.session,
		);
		const evidence = record(before.body).content;
		const head = headState(daemon, user.agentId, session);
		for (const [boundary, rewrite] of [
			["turn", "User: compacted question\nAssistant: kept answer\nUser: after\n"],
			["final", "User: kept question\nAssistant: changed answer\n"],
			["turn", "User: kept question\n"],
		] as const) {
			const refused = await snapshot(daemon, user.connector, user.agentId, session, boundary, "", rewrite);
			assert.equal(refused.status, 409, `${boundary} rewrite`);
			assert.deepEqual(record(refused.body), {
				error: "Transcript rewrite on closed session",
				reason: "transcript_rewrite_on_closed_session",
				retryable: false,
			});
		}
		const after = await request(
			daemon.origin,
			`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
			user.session,
		);
		assert.equal(record(after.body).content, evidence);
		assert.notEqual(record(after.body).completedAt, null);
		assert.deepEqual(headState(daemon, user.agentId, session), head);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			assert.deepEqual(
				db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_uploads WHERE storage_state <> 'consumed'").get(),
				{ count: 0 },
			);
			assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks").get(), { count: 0 });
			assert.deepEqual(db.prepare("SELECT reserved_bytes FROM source_import_capacity").get(), { reserved_bytes: 0 });
			assert.deepEqual(
				db
					.prepare(
						"SELECT COUNT(*) AS count FROM hook_transcript_receipts WHERE agent_id = ? AND session_key = ? AND json_extract(result_json,'$.captureFailed') = 1 AND json_extract(result_json,'$.reason') = 'transcript_rewrite_on_closed_session'",
					)
					.get(user.agentId, session),
				{ count: 3 },
			);
			assert.deepEqual(
				db
					.prepare("SELECT status FROM transcript_capture_jobs WHERE agent_id = ? AND session_key = ?")
					.all(user.agentId, session),
				[{ status: "completed" }],
			);
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 receipt reuse cannot hide a rewind to an earlier full snapshot", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		for (const content of [
			"User: first amber\nAssistant: a",
			"User: second violet\nAssistant: b",
			"User: first amber\nAssistant: a",
		]) {
			success(await snapshot(daemon, user.connector, user.agentId, "rewind", "turn", "", content), "rewind snapshot");
			await until(
				async () => {
					const response = await request(
						daemon.origin,
						`/api/sessions/rewind/transcript?agent_id=${user.agentId}`,
						user.session,
					);
					return response.status === 200 && record(response.body).content === content;
				},
				"current snapshot evidence",
				60_000,
			);
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 turn commits release raw staging and idle settlement closes abandoned heads", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const plain = "User: durable amber\nAssistant: retained";
		for (const [session, content] of [
			["plain-turns", plain],
			["hidden-turns", "User: visible\n<signet-memory>STAGED-HIDDEN-CANARY</signet-memory>\nAssistant: visible"],
		]) {
			if (!session || !content) throw new Error("Missing snapshot fixture");
			const result = success(
				await snapshot(daemon, user.connector, user.agentId, session, "turn", "", content),
				"turn snapshot",
			);
			await until(
				async () => {
					const status = await request(
						daemon.origin,
						`/api/hooks/transcript-capture/${text(result.transcriptCaptureJobId)}?agentId=${user.agentId}`,
						user.connector,
					);
					return status.status === 200 && record(status.body).status === "completed";
				},
				"committed turn capture",
				60_000,
			);
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks").get(), { count: 0 });
				assert.deepEqual(db.prepare("SELECT reserved_bytes FROM source_import_capacity").get(), { reserved_bytes: 0 });
			} finally {
				db.close();
			}
		}
		const next = success(
			await snapshot(daemon, user.connector, user.agentId, "plain-turns", "turn", plain, "\nUser: delta"),
			"canonical-base delta",
		);
		assert.equal(next.transcriptSha256, hash(plain + "\nUser: delta"));
		await until(
			async () => {
				const status = await request(
					daemon.origin,
					`/api/hooks/transcript-capture/${text(next.transcriptCaptureJobId)}?agentId=${user.agentId}`,
					user.connector,
				);
				return status.status === 200 && record(status.body).status === "completed";
			},
			"committed canonical-base delta",
			60_000,
		);
		await daemon.stop();
		initDbAccessor(join(daemon.workspace, "data/signet.db"), { agentsDir: daemon.workspace });
		try {
			await getDbAccessor().withWriteTxAsync((db) =>
				transitionTranscriptCaptureInTx(db, {
					action: "settle",
					idleBefore: new Date(Date.now() + 1000).toISOString(),
				}),
			);
		} finally {
			await closeDbAccessor();
		}
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_heads WHERE closed = 0").get(), {
				count: 0,
			});
			assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks").get(), { count: 0 });
			assert.deepEqual(db.prepare("SELECT reserved_bytes FROM source_import_capacity").get(), { reserved_bytes: 0 });
			assert.deepEqual(
				db.prepare("SELECT COUNT(*) AS count FROM session_transcripts WHERE completed_at IS NOT NULL").get(),
				{ count: 2 },
			);
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 replaces a rewritten transcript after a base mismatch", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "snapshot-rewrite";
		const original = "User: before compaction the violet telescope preserves older details.\nAssistant: confirmed.";
		const rewritten = "User: violet telescope compacted.\nAssistant: concise.";
		const first = success(
			await snapshot(daemon, user.connector, user.agentId, session, "turn", "", original),
			"initial snapshot",
		);
		await until(
			async () => {
				const response = await request(
					daemon.origin,
					`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
					user.session,
				);
				if (response.status !== 200 || record(response.body).content !== original) return false;
				assert.equal(record(response.body).completedAt, null, "A completed turn capture must not finalize the session");
				return true;
			},
			"original open snapshot is durably indexed before rewriting",
			60_000,
		);
		const rejected = await snapshot(daemon, user.connector, user.agentId, session, "turn", rewritten, "");
		assert.equal(rejected.status, 409);
		assert.equal(record(rejected.body).reason, "transcript_base_mismatch");
		const replacement = success(
			await snapshot(daemon, user.connector, user.agentId, session, "turn", "", rewritten),
			"replacement snapshot",
		);
		assert.equal(replacement.transcriptOffset, Buffer.byteLength(rewritten));
		assert.equal(replacement.transcriptSha256, hash(rewritten));
		assert.equal(replacement.transcriptCaptureJobId, first.transcriptCaptureJobId);
		await until(
			async () => {
				const response = await request(
					daemon.origin,
					`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
					user.session,
				);
				return response.status === 200 && text(record(response.body).content) === rewritten;
			},
			"rewritten transcript replaces rather than appends old evidence",
			60_000,
		);
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 upload ids cannot be replayed across session, principal, agent or harness", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			alice = fixture.user("alice"),
			bob = fixture.user("bob");
		const body = "User: secret alpha\nAssistant: ok\n";
		const declared = success(
			await request(daemon.origin, "/api/hooks/session-end/uploads", alice.connector, "POST", {
				agentId: alice.agentId,
				sessionKey: "replay-a",
				harness: "codex",
				boundary: "final",
				baseOffset: 0,
				baseSha256: hash(""),
				totalBytes: Buffer.byteLength(body),
				sha256: hash(body),
			}),
			"replay declaration",
		);
		const id = text(declared.uploadId);
		const uploaded = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${id}`, {
			method: "PATCH",
			headers: {
				authorization: `Bearer ${alice.connector.bearer}`,
				"content-type": "application/octet-stream",
				"upload-offset": "0",
				"upload-checksum": hash(body),
			},
			body,
		});
		assert.equal(uploaded.status, 200, await uploaded.text());
		const end = (credential: Credential, agentId: string, sessionKey: string, harness: string) =>
			request(daemon.origin, "/api/hooks/session-end", credential, "POST", {
				agentId,
				sessionKey,
				harness,
				reason: "session_shutdown",
				transcriptUpload: { uploadId: id },
			});
		assert.equal((await end(alice.connector, alice.agentId, "replay-b", "codex")).status, 404);
		assert.equal((await end(bob.connector, bob.agentId, "replay-a", "codex")).status, 404);
		assert.equal((await end(bob.connector, alice.agentId, "replay-a", "codex")).status, 403);
		assert.equal((await request(daemon.origin, `/api/hooks/session-end/uploads/${id}`, bob.connector)).status, 404);
		assert.equal(
			(
				await request(daemon.origin, "/api/hooks/session-end/uploads", bob.connector, "POST", {
					agentId: alice.agentId,
					sessionKey: "replay-a",
					harness: "codex",
					boundary: "final",
					baseOffset: 0,
					baseSha256: hash(""),
					totalBytes: Buffer.byteLength(body),
					sha256: hash(body),
				})
			).status,
			403,
		);
		assert.equal((await end(alice.connector, alice.agentId, "replay-a", "claude-code")).status, 403);
		success(await end(alice.connector, alice.agentId, "replay-a", "codex"), "bound session-end");
		await until(
			async () => {
				const response = await request(
					daemon.origin,
					`/api/sessions/replay-a/transcript?agent_id=${alice.agentId}`,
					alice.session,
				);
				return response.status === 200 && record(response.body).content === body.trimEnd();
			},
			"bound replay evidence",
			60_000,
		);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			assert.deepEqual(
				db
					.prepare(
						"SELECT COUNT(*) AS count FROM session_transcripts WHERE (session_key = 'replay-b' OR (agent_id = ? AND session_key = 'replay-a')) AND length(content) > 0",
					)
					.get(bob.agentId),
				{ count: 0 },
			);
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("A21 hidden context stays out of live tables and hook paths stay host-local", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const hidden =
			'User: visible question\n<signet-memory source="x">HIDDENCANARY777 secret recall</signet-memory>\nAssistant: visible answer\n';
		const turn = success(
			await snapshot(daemon, user.connector, user.agentId, "hidden-final", "turn", "", hidden),
			"hidden turn",
		);
		await until(
			async () => {
				const status = await request(
					daemon.origin,
					`/api/hooks/transcript-capture/${text(turn.transcriptCaptureJobId)}?agentId=${user.agentId}`,
					user.connector,
				);
				return status.status === 200 && record(status.body).status === "completed";
			},
			"hidden turn committed",
			60_000,
		);
		const split = "User: second <signet-memory>HIDDENCANARY888 split";
		const delta = await snapshot(daemon, user.connector, user.agentId, "hidden-final", "final", hidden, split);
		assert.equal(delta.status, 409);
		assert.equal(record(delta.body).reason, "transcript_base_mismatch");
		success(
			await snapshot(daemon, user.connector, user.agentId, "hidden-final", "final", "", hidden + split),
			"hidden full final",
		);
		await until(
			async () => {
				const response = await request(
					daemon.origin,
					`/api/sessions/hidden-final/transcript?agent_id=${user.agentId}`,
					user.session,
				);
				return response.status === 200 && record(response.body).completedAt !== null;
			},
			"hidden final committed",
			60_000,
		);
		const response = await request(
			daemon.origin,
			`/api/sessions/hidden-final/transcript?agent_id=${user.agentId}`,
			user.session,
		);
		const content = text(record(response.body).content);
		assert.match(content, /visible answer/);
		assert.doesNotMatch(content, /HIDDENCANARY/);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			const tables = db
				.prepare<{ name: string }, []>(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'",
				)
				.all();
			const found: string[] = [];
			for (const table of tables) {
				const columns = db.prepare<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)").all(table.name);
				for (const column of columns) {
					const hit = db
						.prepare<{ count: number }, []>(
							`SELECT COUNT(*) AS count FROM "${table.name}" WHERE instr(CAST("${column.name}" AS BLOB), CAST('HIDDENCANARY' AS BLOB)) > 0`,
						)
						.get();
					if (hit?.count) found.push(`${table.name}.${column.name}`);
				}
			}
			assert.deepEqual(found, []);
		} finally {
			db.close();
		}
		for (const [path, body] of [
			["/api/hooks/session-end", { transcriptPath: "/etc/hostname" }],
			["/api/hooks/user-prompt-submit", { userMessage: "x", transcript_path: "/etc/hostname" }],
			["/api/hooks/stop", { transcriptPath: "/etc/hostname" }],
			["/api/hooks/session-checkpoint-extract", { transcriptPath: "/etc/hostname" }],
		] as const) {
			const denied = await request(daemon.origin, path, user.connector, "POST", {
				harness: "codex",
				sessionKey: "host-path",
				agentId: user.agentId,
				...body,
			});
			assert.equal(denied.status, 403, path);
			assert.equal(record(denied.body).reason, "host_operation_local_only", path);
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);
