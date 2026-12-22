import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { OrgDaemon } from "./daemon";
import { record, request, success, text, until, type Credential, type Reply } from "./http";

export const hash = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");

export async function retryUnderPressure(deliver: () => Promise<Reply>): Promise<Reply> {
	const end = Date.now() + 30_000;
	while (true) {
		const reply = await deliver();
		if (reply.status !== 503 || Date.now() >= end) return reply;
		await Bun.sleep(100);
	}
}

export async function snapshot(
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

export async function committed(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	jobId: unknown,
	label: string,
) {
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

export async function uploadLarge(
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

export function assertStagingReleased(daemon: OrgDaemon, agentId: string, sessionKey: string): void {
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
