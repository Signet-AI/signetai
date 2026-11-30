import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { OrgDaemon } from "./daemon";
import { transitionTranscriptCaptureInTx } from "../../../platform/daemon/src/transcript-capture-owner";
import { initDbAccessor, getDbAccessor, closeDbAccessor } from "../../../platform/daemon/src/db-accessor";
import { Fixture } from "./fixture";
import { record, request, success, text, until, type Credential } from "./http";

const hash = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");
async function snapshot(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	sessionKey: string,
	boundary: "turn" | "final",
	base: string,
	delta: string,
) {
	const declared = await request(daemon.origin, "/api/hooks/session-end/uploads", credential, "POST", {
		agentId,
		sessionKey,
		harness: "codex",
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
			harness: "codex",
			reason: boundary === "turn" ? "turn_snapshot" : "session_shutdown",
			transcriptUpload: { uploadId: id },
		});
	const [first, duplicate] = await Promise.all([deliver(), deliver()]);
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

test("A21 250 MiB closed snapshots fail cleanly without blocking owner reads", async () => {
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
		const bytes = Buffer.alloc(250 * 1024 * 1024);
		bytes.write(original);
		bytes.fill(Buffer.from(`User: ${"q".repeat(60)}\nAssistant: ${"a".repeat(60)}\n`), Buffer.byteLength(original));
		const id = text(
			success(
				await request(daemon.origin, "/api/hooks/session-end/uploads", user.connector, "POST", {
					agentId: user.agentId,
					harness: "codex",
					sessionKey: session,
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
					authorization: `Bearer ${user.connector.bearer}`,
					"content-type": "application/octet-stream",
					"upload-offset": String(offset),
					"upload-checksum": createHash("sha256").update(chunk).digest("hex"),
				},
				body: chunk,
			});
			assert.equal(response.status, 200, await response.text());
		}
		const latencies: number[] = [];
		let stop = false;
		const probe = (async () => {
			while (!stop) {
				const started = performance.now();
				const response = await request(
					daemon.origin,
					`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
					user.session,
				);
				latencies.push(performance.now() - started);
				assert.equal(response.status, 200);
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		})();
		try {
			const deliver = () =>
				request(daemon.origin, "/api/hooks/session-end", user.connector, "POST", {
					agentId: user.agentId,
					harness: "codex",
					sessionKey: session,
					reason: "turn_snapshot",
					transcriptUpload: { uploadId: id },
				});
			const result = await deliver();
			assert.equal(result.status, 413);
			assert.equal(record(result.body).reason, "transcript_comparison_limit");
			assert.equal(record(result.body).retryable, false);
			const replay = await deliver();
			assert.equal(replay.status, 413);
			assert.deepEqual(replay.body, result.body);
			await new Promise((resolve) => setTimeout(resolve, 250));
		} finally {
			stop = true;
			await probe;
		}
		assert(latencies.length >= 20);
		latencies.sort((a, b) => a - b);
		const p95 = latencies[Math.floor(latencies.length * 0.95)];
		assert(p95 !== undefined && p95 < 50, `owner read p95 ${p95} ms`);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			assert.deepEqual(db.prepare("SELECT reserved_bytes FROM source_import_capacity").get(), { reserved_bytes: 0 });
			assert.deepEqual(db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks").get(), { count: 0 });
			assert.deepEqual(
				db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_uploads WHERE storage_state <> 'consumed'").get(),
				{ count: 0 },
			);
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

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
