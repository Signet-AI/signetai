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
		assert.equal(record(late.body).reason, "session_closed");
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
