import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { readHookUploadTranscript } from "../../transcripts/capture/hook-uploads";
import {
	dbOwnerCaptureTransition,
	dbOwnerEnqueueTranscriptCapture,
	getDbOwnerForAccessor,
} from "../../db/owner/runtime";
import type { CaptureLease } from "@signet/core-binding";
import { detachHookUploadSessionBatchInTx, purgeHookUploadSessionBatchInTx } from "../../transcripts/capture/owner";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test("pending and failed hook snapshots retain each byte once until canonical commit or explicit purge", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hook-snapshot-storage-"));
	try {
		await initTestDbAccessor(join(directory, "data/signet.db"), { agentsDir: directory });
		const accessor = getDbAccessor();
		const owner = await getDbOwnerForAccessor(accessor);
		const options = { operation: "capture.fixture", deadlineMs: 5_000 };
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
			await accessor.withWriteTxAsync((db) => {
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
			});
			jobId = await dbOwnerEnqueueTranscriptCapture(
				owner,
				{
					input: {
						basePath: directory,
						workspaceRoots: [directory],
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
				},
				options,
			);
			base += delta;
			const storage = await accessor.withReadDbAsync((db) =>
				db.prepare("SELECT SUM(length(content)) AS bytes FROM hook_transcript_chunks").get(),
			);
			expect(storage).toEqual({ bytes: Buffer.byteLength(base) });
		}
		if (!jobId) throw new Error("Capture was not admitted");
		const captureId = jobId;
		const token = crypto.randomUUID();
		const at = new Date().toISOString();
		const grant = await owner.submit<CaptureLease | null>(
			{
				kind: "domain",
				ownerKind: "transcript_capture_transition",
				command: {
					op: "capture.lease",
					payload: {
						requestId: token,
						now: at,
						deadlineMs: 5_000,
						actor: { kind: "scheduler" },
						target: { kind: "workspace" },
						input: { lease: { token, expiresAt: new Date(Date.now() + 60_000).toISOString() } },
					},
				},
			},
			{ ...options, lane: "write" },
		).result;
		if (!grant || grant.lease.jobId !== captureId) throw new Error("Missing fixture lease");
		await owner.submit<number>(
			{
				kind: "domain",
				ownerKind: "transcript_capture_transition",
				command: {
					op: "capture.fail",
					payload: {
						requestId: `fail-${token}`,
						now: at,
						deadlineMs: 5_000,
						actor: {
							kind: "continuation",
							continuation: {
								kind: "capture",
								lease: grant.lease,
								source: grant.source,
								lifecycleToken: grant.lifecycleToken,
							},
						},
						target: { kind: "agent", scope: grant.scope },
						input: { terminal: true, error: "fixture canonical commit failed" },
					},
				},
			},
			{ ...options, lane: "write" },
		).result;
		expect(
			await accessor.withReadDbAsync((db) =>
				db.prepare("SELECT SUM(length(content)) AS bytes FROM hook_transcript_chunks").get(),
			),
		).toEqual({ bytes: Buffer.byteLength(base) });
		await dbOwnerCaptureTransition(
			owner,
			{ action: "settle", idleBefore: new Date(Date.now() + 1000).toISOString() },
			options,
		);
		expect(
			await accessor.withReadDbAsync((db) => db.prepare("SELECT reserved_bytes FROM source_import_capacity").get()),
		).toEqual({ reserved_bytes: Buffer.byteLength(base) });
		expect(
			await accessor.withReadDbAsync((db) =>
				db
					.prepare(
						"SELECT json_extract(result_json,'$.queued') AS queued,json_extract(result_json,'$.captureFailed') AS captureFailed FROM hook_transcript_receipts WHERE id = ?",
					)
					.get(id),
			),
		).toEqual({ queued: 0, captureFailed: 1 });
		expect(
			await accessor.withReadDbAsync((db) =>
				db
					.prepare("SELECT closed FROM hook_transcript_heads WHERE agent_id = ? AND session_key = ?")
					.get("agent-a", "pending-session"),
			),
		).toEqual({ closed: 0 });
		const stopped = AbortSignal.abort(new Error("The capture worker stopped"));
		await expect(readHookUploadTranscript("agent-a", jobId, id, stopped)).rejects.toBe(stopped.reason);
		expect(await readHookUploadTranscript("agent-a", jobId, id)).toEqual({
			everFinalized: false,
			raw: base,
			sha256: hash(base),
			sizeBytes: Buffer.byteLength(base),
		});
		await accessor.withWriteTxAsync((db) => {
			for (let batch = 0; batch < 16; batch++) {
				const detached = detachHookUploadSessionBatchInTx(db, "agent-a", "pending-session");
				const purged = purgeHookUploadSessionBatchInTx(db, "agent-a", "pending-session");
				if (!detached.pending && !purged.pending) return;
			}
			throw new Error("Explicit hook purge did not settle");
		});
		expect(
			await accessor.withReadDbAsync((db) => db.prepare("SELECT reserved_bytes FROM source_import_capacity").get()),
		).toEqual({ reserved_bytes: 0 });
		expect(
			await accessor.withReadDbAsync((db) => db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks").get()),
		).toEqual({ count: 0 });
	} finally {
		await closeDbAccessor();
		await rm(directory, { recursive: true, force: true });
	}
});
