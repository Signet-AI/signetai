import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor, initDbAccessor } from "./db-accessor";
import { readHookUploadTranscript } from "./hook-transcript-uploads";
import { enqueueTranscriptCaptureInTx } from "./transcript-capture-owner";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test("pending hook snapshots retain each uploaded byte once without recopying their bases", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hook-snapshot-storage-"));
	try {
		initDbAccessor(join(directory, "data/signet.db"), { agentsDir: directory });
		const accessor = getDbAccessor();
		let base = "";
		let id = "";
		let jobId: string | null = null;
		for (const delta of ["User: " + "x".repeat(60_000) + "\n", "Assistant: first\n", "User: second\n"]) {
			id = crypto.randomUUID();
			const upload = {
				kind: "hook" as const,
				agentId: "agent-a",
				fileId: id,
				principalId: "alice",
				credentialKind: "connector_key",
				credentialId: "key-a",
				harness: "codex",
				sessionKey: "pending-session",
			};
			const at = new Date().toISOString();
			jobId = await accessor.withWriteTxAsync((db) => {
				db.prepare(
					"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,boundary,base_offset,base_sha256,upload_size,upload_offset,storage_state,reserved_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'sealed',?)",
				).run(
					id,
					upload.agentId,
					upload.principalId,
					upload.credentialKind,
					upload.credentialId,
					upload.harness,
					upload.sessionKey,
					hash(delta),
					"turn",
					Buffer.byteLength(base),
					hash(base),
					Buffer.byteLength(delta),
					Buffer.byteLength(delta),
					Buffer.byteLength(delta),
				);
				db.prepare("UPDATE source_import_capacity SET reserved_bytes = reserved_bytes + ? WHERE id = 1").run(
					Buffer.byteLength(delta),
				);
				db.prepare(
					"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES (?,?,0,0,?,?)",
				).run(upload.agentId, id, hash(delta), Buffer.from(delta));
				return enqueueTranscriptCaptureInTx(db, {
					input: {
						agentId: upload.agentId,
						harness: upload.harness,
						sessionKey: upload.sessionKey,
						sessionId: upload.sessionKey,
						project: null,
						transcript: "",
						capturedAt: at,
						endedAt: null,
						upload,
					},
					source: { path: `signet-upload:${id}`, sizeBytes: Buffer.byteLength(delta), mtimeMs: 0 },
					sourceIdentity: "pending-hook-session",
					sourceSha256: hash(delta),
					stored: null,
					id: crypto.randomUUID(),
					createdAt: at,
					maxAttempts: 3,
				});
			});
			base += delta;
			const storage = await accessor.withReadDbAsync((db) =>
				db.prepare("SELECT SUM(length(content)) AS bytes FROM hook_transcript_chunks").get(),
			);
			expect(storage).toEqual({ bytes: Buffer.byteLength(base) });
		}
		if (!jobId) throw new Error("Capture was not admitted");
		expect(await readHookUploadTranscript("agent-a", jobId, id)).toEqual({
			raw: base,
			sha256: hash(base),
			sizeBytes: Buffer.byteLength(base),
		});
	} finally {
		await closeDbAccessor();
		await rm(directory, { recursive: true, force: true });
	}
});
