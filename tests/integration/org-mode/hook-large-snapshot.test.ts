import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { Database } from "bun:sqlite";
import { OrgDaemon } from "./daemon";
import { Fixture } from "./fixture";
import { record, request, success, text, until } from "./http";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
for (const [mebibytes, waitForCommit] of [
	[64, false],
	[2, true],
] as const) {
	test(`A21 admits a delta against a ${mebibytes} MiB ${waitForCommit ? "committed" : "pending"} snapshot`, async () => {
		const daemon = await OrgDaemon.create();
		try {
			const fixture = await Fixture.createIdentity(daemon),
				user = fixture.user("alice");
			const line = `User: ${"x".repeat(1000)}\nAssistant: ok\n`;
			const base = line.repeat(Math.floor((mebibytes * 1024 * 1024) / line.length));
			let prefix = "";
			for (const delta of [base, "User: next turn\n"]) {
				const declaration = success(
					await request(daemon.origin, "/api/hooks/session-end/uploads", user.connector, "POST", {
						agentId: user.agentId,
						sessionKey: "large-pending",
						harness: "codex",
						boundary: "turn",
						baseOffset: Buffer.byteLength(prefix),
						baseSha256: hash(prefix),
						totalBytes: Buffer.byteLength(delta),
						sha256: hash(delta),
					}),
					"large declaration",
				);
				const id = text(declaration.uploadId);
				for (let offset = 0; offset < delta.length; offset += 1024 * 1024) {
					const chunk = delta.slice(offset, offset + 1024 * 1024);
					const uploaded = await fetch(`${daemon.origin}/api/hooks/session-end/uploads/${id}`, {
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
				const result = await request(daemon.origin, "/api/hooks/session-end", user.connector, "POST", {
					agentId: user.agentId,
					sessionKey: "large-pending",
					harness: "codex",
					transcriptUpload: { uploadId: id },
				});
				assert.equal(result.status, 200, JSON.stringify(result.body));
				if (waitForCommit) {
					const job = text(success(result, "capture admission").transcriptCaptureJobId);
					await until(
						async () => {
							const status = success(
								await request(
									daemon.origin,
									`/api/hooks/transcript-capture/${job}?agentId=${user.agentId}`,
									user.connector,
								),
								"capture status",
							);
							if (status.status === "dead") throw new Error(String(status.error));
							return status.status === "completed";
						},
						"large canonical capture commit",
						60_000,
					);
				}
				prefix += delta;
			}
		} catch (error) {
			const diagnostic = `${daemon.stdout}\n${daemon.stderr}`
				.split("\n")
				.filter((line) => /Error|Transcript|Session end|DB owner/.test(line))
				.join("\n");
			throw new Error(`${error instanceof Error ? error.message : String(error)}\n${diagnostic}`, { cause: error });
		} finally {
			await daemon.dispose();
		}
	}, 180_000);
}

test("A21 captures a 100 MiB local transcript path without replacing the DB owner", async () => {
	const daemon = await OrgDaemon.create(async (created) => {
		const config = join(created.workspace, "agent.yaml");
		await writeFile(config, (await readFile(config, "utf8")).replace("auth:\n  mode: team", "auth:\n  mode: local"));
	});
	try {
		const sessionKey = "large-local-path",
			transcriptPath = join(daemon.root, "large-local.txt");
		const block = `User: ${"x".repeat(1000)}\nAssistant: ok\n`.repeat(1024);
		const file = await open(transcriptPath, "w");
		try {
			for (let written = 0; written < 100 * 1024 * 1024; written += Buffer.byteLength(block)) await file.write(block);
			await file.write("User: LASTLOCALTURN\n");
		} finally {
			await file.close();
		}
		const owner = async () => record(record((await request(daemon.origin, "/health")).body).dbOwner);
		const before = await owner();
		const failedReads: string[] = [];
		let reads = 0,
			probing = true;
		const probe = (async () => {
			while (probing) {
				const response = await request(daemon.origin, "/api/memories?limit=1");
				reads++;
				if (response.status !== 200) failedReads.push(`${response.status} ${JSON.stringify(response.body)}`);
				await Bun.sleep(10);
			}
		})();
		try {
			const ended = success(
				await request(daemon.origin, "/api/hooks/session-end", {}, "POST", {
					harness: "codex",
					sessionKey,
					transcriptPath,
					reason: "session_shutdown",
				}),
				"large local session end",
			);
			assert.equal(ended.queued, true);
			const job = text(ended.transcriptCaptureJobId);
			await until(
				async () => {
					const current = await owner();
					assert.equal(current.generation, before.generation, "DB owner was replaced during capture");
					const status = success(
						await request(daemon.origin, `/api/hooks/transcript-capture/${job}`),
						"large local capture status",
					);
					if (status.status === "dead") throw new Error(String(status.error));
					return status.status === "completed";
				},
				"100 MiB local transcript committed",
				240_000,
			);
		} finally {
			probing = false;
			await probe;
		}
		assert.deepEqual(failedReads, [], "concurrent reads failed during capture");
		assert(reads >= 20, `only ${reads} concurrent reads`);
		const after = await owner();
		assert.equal(after.generation, before.generation);
		assert.equal(after.pid, before.pid);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			const row = db
				.prepare(
					"SELECT length(CAST(content AS BLOB)) AS bytes, substr(content, -13) AS tail FROM session_transcripts WHERE session_key = ?",
				)
				.get(sessionKey);
			assert(row !== null && typeof row === "object");
			const stored = record(row);
			assert(Number(stored.bytes) > 100 * 1024 * 1024, `stored ${String(stored.bytes)} bytes`);
			assert.equal(stored.tail, "LASTLOCALTURN");
		} finally {
			db.close();
		}
	} catch (error) {
		const diagnostic = `${daemon.stdout}\n${daemon.stderr}`
			.split("\n")
			.filter((line) => /Error|Transcript|Session end|DB owner|frame/.test(line))
			.slice(-40)
			.join("\n");
		throw new Error(`${error instanceof Error ? error.message : String(error)}\n${diagnostic}`, { cause: error });
	} finally {
		await daemon.dispose();
	}
}, 600_000);

test("A21 a capture attempt whose DB owner dies mid-job is settled rather than left processing", async () => {
	const daemon = await OrgDaemon.create(async (created) => {
		const config = join(created.workspace, "agent.yaml");
		await writeFile(config, (await readFile(config, "utf8")).replace("auth:\n  mode: team", "auth:\n  mode: local"));
	});
	try {
		const sessionKey = "owner-death-capture",
			transcriptPath = join(daemon.root, "owner-death.txt");
		const block = `User: ${"x".repeat(1000)}\nAssistant: ok\n`.repeat(1024);
		const file = await open(transcriptPath, "w");
		try {
			for (let written = 0; written < 100 * 1024 * 1024; written += Buffer.byteLength(block)) await file.write(block);
			await file.write("User: LASTOWNERDEATHTURN\n");
		} finally {
			await file.close();
		}
		const owner = async () => record(record((await request(daemon.origin, "/health")).body).dbOwner);
		const before = await owner();
		const ended = success(
			await request(daemon.origin, "/api/hooks/session-end", {}, "POST", {
				harness: "codex",
				sessionKey,
				transcriptPath,
				reason: "session_shutdown",
			}),
			"owner death session end",
		);
		const job = text(ended.transcriptCaptureJobId);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			const attempt = () =>
				record(db.prepare("SELECT status, attempts FROM transcript_capture_jobs WHERE id = ?").get(job));
			await until(async () => attempt().status === "processing", "capture processing", 60_000);
			const leased = Number(attempt().attempts);
			await Bun.spawn(["kill", "-KILL", String(before.pid)]).exited;
			const killed = performance.now();
			await until(
				async () => attempt().status !== "processing" || Number(attempt().attempts) > leased,
				"retired capture attempt settled",
				60_000,
			);
			console.log("retired capture attempt settled ms", Math.round(performance.now() - killed));
		} finally {
			db.close();
		}
	} catch (error) {
		const diagnostic = `${daemon.stdout}\n${daemon.stderr}`
			.split("\n")
			.filter((line) => /Error|Transcript|transcript|DB owner|drain/.test(line))
			.slice(-40)
			.join("\n");
		throw new Error(`${error instanceof Error ? error.message : String(error)}\n${diagnostic}`, { cause: error });
	} finally {
		await daemon.dispose();
	}
}, 600_000);
