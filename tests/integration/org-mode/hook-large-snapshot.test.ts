import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { storedTranscript } from "../../../platform/daemon/test-support/transcript-evidence";
import { test } from "bun:test";
import { Database } from "bun:sqlite";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import { OrgDaemon } from "./daemon";
import { Fixture } from "./fixture";
import { record, request, success, text, until } from "./http";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const SESSION_META = `${JSON.stringify({ type: "session_meta", payload: { id: "a21" } })}\n`;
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
			transcriptPath = join(daemon.root, "large-local.jsonl");
		const block = `User: ${"x".repeat(1000)}\nAssistant: ok\n`.repeat(1024);
		const file = await open(transcriptPath, "w");
		try {
			await file.write(SESSION_META);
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
		await daemon.restart();
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			const stored = storedTranscript(db, "session_key = ?", sessionKey) ?? "";
			const bytes = Buffer.byteLength(stored);
			assert(bytes > 100 * 1024 * 1024, `stored ${bytes} bytes`);
			assert.equal(stored.slice(-13), "LASTLOCALTURN");
			const source = await readFile(transcriptPath, "utf8");
			assert(stored === source.slice(0, -1), "stored transcript differs from its source");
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

test("A21 a short-line local capture keeps the event loop responsive and stops without SIGKILL", async () => {
	const daemon = await OrgDaemon.create(async (created) => {
		const config = join(created.workspace, "agent.yaml");
		await writeFile(config, (await readFile(config, "utf8")).replace("auth:\n  mode: team", "auth:\n  mode: local"));
		created.preload = join(import.meta.dir, "event-loop-probe.ts");
		created.env.SIGNET_TEST_EVENT_LOOP_PROBE = join(created.root, "event-loop.txt");
	});
	try {
		const shortLines = (name: string) =>
			`${SESSION_META}${"<p>hello world</p>\n".repeat(Math.floor((16 * 1024 * 1024) / 19))}User: ${name}\n`;
		const raw = shortLines("LASTSHORTLINE");
		const transcriptPath = join(daemon.root, "short-lines.jsonl");
		await writeFile(transcriptPath, raw);
		const captureStatus = async (job: string) =>
			success(await request(daemon.origin, `/api/hooks/transcript-capture/${job}`), "short-line capture status");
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
		const started = Date.now();
		try {
			const ended = success(
				await request(daemon.origin, "/api/hooks/session-end", {}, "POST", {
					harness: "codex",
					sessionKey: "short-lines",
					transcriptPath,
					reason: "session_shutdown",
				}),
				"short-line session end",
			);
			const job = text(ended.transcriptCaptureJobId);
			await until(
				async () => {
					const status = await captureStatus(job);
					if (status.status === "dead" || status.status === "failed") throw new Error(String(status.error));
					return status.status === "completed";
				},
				"short-line capture committed",
				120_000,
			);
		} finally {
			probing = false;
			await probe;
		}
		const finished = Date.now();
		const blocks = (await readFile(join(daemon.root, "event-loop.txt"), "utf8"))
			.split("\n")
			.filter(Boolean)
			.map((line) => line.split(" ").map(Number))
			.filter(([at]) => at !== undefined && at >= started && at <= finished)
			.map(([, blocked]) => blocked ?? 0);
		assert(Math.max(0, ...blocks) < 200, `event loop blocked for ${Math.max(...blocks)} ms during capture`);
		assert.deepEqual(failedReads, [], "concurrent reads failed during capture");
		assert(reads >= 20, `only ${reads} concurrent reads`);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			assert.equal(
				storedTranscript(db, "session_key = ?", "short-lines"),
				raw.slice(0, -1),
				"stored transcript differs from the canonical text",
			);
		} finally {
			db.close();
		}
		const jsonl = (
			await readFile(join(resolveWorkspaceLayout(daemon.workspace).transcripts, "codex", "transcript.jsonl"), "utf8")
		)
			.trim()
			.split("\n")
			.map((line) => record(JSON.parse(line)));
		assert.deepEqual(
			jsonl.map((entry) => [entry.seq, entry.role, entry.content]),
			[
				[1, "unknown", raw.slice(0, raw.lastIndexOf("\nUser: "))],
				[2, "user", "LASTSHORTLINE"],
			],
		);

		const interruptedPath = join(daemon.root, "short-lines-interrupted.jsonl");
		await writeFile(interruptedPath, shortLines("INTERRUPTED"));
		const interrupted = text(
			success(
				await request(daemon.origin, "/api/hooks/session-end", {}, "POST", {
					harness: "codex",
					sessionKey: "short-lines-interrupted",
					transcriptPath: interruptedPath,
					reason: "session_shutdown",
				}),
				"interrupted session end",
			).transcriptCaptureJobId,
		);
		await until(
			async () => (await captureStatus(interrupted)).status === "processing",
			"interrupted capture processing",
			60_000,
		);
		await Bun.sleep(300);
		const stopping = performance.now();
		await daemon.stop();
		const stopMs = performance.now() - stopping;
		assert(stopMs < 10_000, `graceful stop took ${Math.round(stopMs)} ms`);
		await daemon.start();
		await until(
			async () => {
				const status = await captureStatus(interrupted);
				if (status.status === "dead") throw new Error(String(status.error));
				return status.status === "completed";
			},
			"interrupted capture committed after the restart",
			120_000,
		);
		const reopened = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			for (const [key, name] of [
				["short-lines", "LASTSHORTLINE"],
				["short-lines-interrupted", "INTERRUPTED"],
			] as const)
				assert(
					storedTranscript(reopened, "session_key = ?", key) === shortLines(name).slice(0, -1),
					`${key} differs from its source after the restart`,
				);
		} finally {
			reopened.close();
		}
	} catch (error) {
		const diagnostic = `${daemon.stdout}\n${daemon.stderr}`
			.split("\n")
			.filter((line) => /Error|Transcript|transcript|DB owner|Shutting/.test(line))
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
			transcriptPath = join(daemon.root, "owner-death.jsonl");
		const block = `User: ${"x".repeat(1000)}\nAssistant: ok\n`.repeat(1024);
		const file = await open(transcriptPath, "w");
		try {
			await file.write(SESSION_META);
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
