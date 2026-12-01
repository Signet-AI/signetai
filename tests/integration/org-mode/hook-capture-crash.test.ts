import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import { OrgDaemon } from "./daemon";
import { Fixture } from "./fixture";
import { record, request, success, text, until } from "./http";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
async function holdSourceLock(workspace: string, agentId: string, sessionKey: string): Promise<() => Promise<void>> {
	const token = hash(`${agentId}\0session:${sessionKey}`).slice(0, 32);
	const lock = join(resolveWorkspaceLayout(workspace).runtime, "locks", `transcript-capture-${token}.lock`);
	await mkdir(lock, { recursive: true });
	await writeFile(
		join(lock, "owner.json"),
		JSON.stringify({ pid: process.pid, token: "held-by-test", created_at: new Date().toISOString() }),
	);
	return () => rm(lock, { recursive: true, force: true });
}

test("a capture that keeps killing the daemon is quarantined with its evidence and an operator retry completes it", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("audra");
		const line = `User: ${"x".repeat(1000)}\nAssistant: ok\n`;
		const snapshot = `${line.repeat(Math.floor((8 * 1024 * 1024) / line.length))}User: LASTTURN\n`;
		const releaseSourceLock = await holdSourceLock(daemon.workspace, user.agentId, "poison-session");
		const declaration = success(
			await request(daemon.origin, "/api/hooks/session-end/uploads", user.connector, "POST", {
				agentId: user.agentId,
				sessionKey: "poison-session",
				harness: "codex",
				totalBytes: Buffer.byteLength(snapshot),
				sha256: hash(snapshot),
			}),
			"poison declaration",
		);
		const uploadId = text(declaration.uploadId);
		for (let offset = 0; offset < snapshot.length; offset += 1024 * 1024) {
			const chunk = snapshot.slice(offset, offset + 1024 * 1024);
			const uploaded = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${uploadId}`, {
				method: "PATCH",
				headers: {
					authorization: `Bearer ${user.connector.bearer}`,
					"content-type": "application/octet-stream",
					"upload-offset": String(offset),
					"upload-checksum": hash(chunk),
				},
				body: chunk,
			});
			assert.equal(uploaded.status, 200, await uploaded.text());
		}
		const ended = success(
			await request(daemon.origin, "/api/hooks/session-end", user.connector, "POST", {
				agentId: user.agentId,
				sessionKey: "poison-session",
				harness: "codex",
				transcriptUpload: { uploadId },
			}),
			"poison session end",
		);
		const jobId = text(ended.transcriptCaptureJobId);
		const job = async () =>
			success(
				await request(daemon.origin, `/api/hooks/transcript-capture/${jobId}?agentId=${user.agentId}`, user.connector),
				"capture status",
			);
		const dbPath = join(daemon.workspace, "data/signet.db");
		const stored = () => {
			const db = new Database(dbPath, { readonly: true });
			try {
				return {
					job: db
						.query<{ status: string; attempts: number; error: string | null }, [string]>(
							"SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?",
						)
						.get(jobId),
					stagedBytes:
						db
							.query<{ bytes: number }, [string]>(
								"SELECT COALESCE(SUM(length(content)), 0) AS bytes FROM hook_transcript_chunks WHERE file_id = ?",
							)
							.get(uploadId)?.bytes ?? 0,
				};
			} finally {
				db.close();
			}
		};
		const processing = async (crashes: number) =>
			await until(
				async () => {
					const current = await job();
					if (current.status === "completed" || current.status === "quarantined" || current.status === "dead")
						throw new Error(`capture settled before the crash: ${JSON.stringify(current)}`);
					const marker =
						crashes === 0 ? current.error === null : String(current.error).startsWith(`crashed_daemon (${crashes}/2)`);
					return current.status === "processing" && marker;
				},
				`capture processing after ${crashes} crash(es)`,
				60_000,
			);

		for (let crash = 0; crash < 2; crash++) {
			if (crash > 0) await daemon.start();
			await processing(crash);
			await new Promise((resolve) => setTimeout(resolve, 200));
			const pid = daemon.child?.pid;
			assert(pid);
			process.kill(pid, "SIGKILL");
			await daemon.stop();
			expect(stored().job).toMatchObject({ status: "processing", attempts: crash + 1 });
		}

		await daemon.start();
		await until(async () => (await job()).status === "quarantined", "poison capture quarantined at boot", 30_000);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		const quarantined = await job();
		expect(quarantined.status).toBe("quarantined");
		expect(text(quarantined.error)).toStartWith("crashed_daemon (2/2)");
		expect(stored()).toEqual({
			job: { status: "quarantined", attempts: 2, error: text(quarantined.error) },
			stagedBytes: Buffer.byteLength(snapshot),
		});
		const health = record((await request(daemon.origin, "/health")).body);
		expect(health.pid).toBe(daemon.child?.pid);

		const other = `User: healthy question\nAssistant: healthy answer\n`;
		const healthyDeclaration = success(
			await request(daemon.origin, "/api/hooks/session-end/uploads", user.connector, "POST", {
				agentId: user.agentId,
				sessionKey: "healthy-session",
				harness: "codex",
				totalBytes: Buffer.byteLength(other),
				sha256: hash(other),
			}),
			"healthy declaration",
		);
		const healthyUpload = text(healthyDeclaration.uploadId);
		const patched = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${healthyUpload}`, {
			method: "PATCH",
			headers: {
				authorization: `Bearer ${user.connector.bearer}`,
				"content-type": "application/octet-stream",
				"upload-offset": "0",
				"upload-checksum": hash(other),
			},
			body: other,
		});
		assert.equal(patched.status, 200, await patched.text());
		const healthyJob = text(
			success(
				await request(daemon.origin, "/api/hooks/session-end", user.connector, "POST", {
					agentId: user.agentId,
					sessionKey: "healthy-session",
					harness: "codex",
					transcriptUpload: { uploadId: healthyUpload },
				}),
				"healthy session end",
			).transcriptCaptureJobId,
		);
		await until(
			async () =>
				success(
					await request(
						daemon.origin,
						`/api/hooks/transcript-capture/${healthyJob}?agentId=${user.agentId}`,
						user.connector,
					),
					"healthy capture status",
				).status === "completed",
			"healthy capture beside the quarantined one",
			60_000,
		);
		expect((await job()).status).toBe("quarantined");

		await releaseSourceLock();
		const retry = success(
			await request(daemon.origin, "/api/org/operator/jobs", user.session, "POST", {
				action: "queue.requeue",
				agentId: user.agentId,
				options: { dryRun: false, tables: ["capture"] },
			}),
			"operator capture retry",
		);
		await until(
			async () =>
				success(await request(daemon.origin, `/api/org/jobs/${text(retry.jobId)}`, user.session), "retry job")
					.status === "complete",
			"operator retry job",
			30_000,
		);
		await until(
			async () => {
				const current = await job();
				if (current.status === "quarantined" || current.status === "dead")
					throw new Error(`retried capture did not complete: ${JSON.stringify(current)}`);
				return current.status === "completed";
			},
			"retried capture completion",
			120_000,
		);
		expect(stored().job).toEqual({ status: "completed", attempts: 1, error: null });
		const transcript = new Database(dbPath, { readonly: true });
		try {
			const row = transcript
				.query<{ size: number; tail: string }, [string]>(
					"SELECT length(content) AS size, substr(content, -14) AS tail FROM session_transcripts WHERE session_key = ?",
				)
				.get("poison-session");
			expect(row?.tail).toBe("User: LASTTURN");
		} finally {
			transcript.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 600_000);

test("stopping the daemon while a capture waits for its source lock is prompt and consumes no attempt", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("audra");
		const snapshot = "User: waits for the source lock\nAssistant: then completes\n";
		const releaseSourceLock = await holdSourceLock(daemon.workspace, user.agentId, "locked-session");
		const declaration = success(
			await request(daemon.origin, "/api/hooks/session-end/uploads", user.connector, "POST", {
				agentId: user.agentId,
				sessionKey: "locked-session",
				harness: "codex",
				totalBytes: Buffer.byteLength(snapshot),
				sha256: hash(snapshot),
			}),
			"locked declaration",
		);
		const uploadId = text(declaration.uploadId);
		const patched = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${uploadId}`, {
			method: "PATCH",
			headers: {
				authorization: `Bearer ${user.connector.bearer}`,
				"content-type": "application/octet-stream",
				"upload-offset": "0",
				"upload-checksum": hash(snapshot),
			},
			body: snapshot,
		});
		assert.equal(patched.status, 200, await patched.text());
		const jobId = text(
			success(
				await request(daemon.origin, "/api/hooks/session-end", user.connector, "POST", {
					agentId: user.agentId,
					sessionKey: "locked-session",
					harness: "codex",
					transcriptUpload: { uploadId },
				}),
				"locked session end",
			).transcriptCaptureJobId,
		);
		const job = async () =>
			success(
				await request(daemon.origin, `/api/hooks/transcript-capture/${jobId}?agentId=${user.agentId}`, user.connector),
				"capture status",
			);
		const stored = () => {
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				return db
					.query<{ status: string; attempts: number; error: string | null }, [string]>(
						"SELECT status, attempts, error FROM transcript_capture_jobs WHERE id = ?",
					)
					.get(jobId);
			} finally {
				db.close();
			}
		};
		for (let cycle = 0; cycle < 3; cycle++) {
			if (cycle > 0) await daemon.start();
			await until(async () => (await job()).status === "processing", "capture waiting on the source lock", 30_000);
			await new Promise((resolve) => setTimeout(resolve, 300));
			const started = performance.now();
			await daemon.stop();
			expect(performance.now() - started).toBeLessThan(5_000);
			expect(stored()).toEqual({ status: "pending", attempts: 0, error: null });
		}
		await releaseSourceLock();
		await daemon.start();
		await until(async () => (await job()).status === "completed", "capture after the lock is released", 60_000);
		expect(stored()).toEqual({ status: "completed", attempts: 1, error: null });
	} finally {
		await daemon.dispose();
	}
}, 300_000);
