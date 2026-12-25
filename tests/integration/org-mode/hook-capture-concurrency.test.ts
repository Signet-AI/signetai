import assert from "node:assert/strict";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { mkdir, open, readFile, rm, writeFile, type FileHandle } from "node:fs/promises";
import { test } from "bun:test";
import { NodeTransport, resolveTarget } from "../../../libs/sdk/src/node";
import { hookLifecycle as codexHookLifecycle } from "../../../integrations/codex/connector/src/hook-lifecycle";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
const TRANSCRIPT_CAPTURE_SESSION_LIMIT = 4;
const LOCK_TIMEOUT_MS = 250;
import { OrgDaemon } from "./daemon";
import { Fixture, connector } from "./fixture";
import { record, request, success, text, until, type Credential, type Reply } from "./http";

interface BlockedCapture {
	readonly daemon: OrgDaemon;
	readonly agentId: string;
	readonly sessionKey: string;
	readonly harness: string;
	readonly credential: Credential;
	readonly viewer: Credential;
	readonly path: string;
	readonly stopped: Promise<Reply>;
	readonly requests: Promise<Reply>[];
	readonly release: () => Promise<void>;
}

async function withBlockedCapture(
	harness: string,
	verify: (capture: BlockedCapture) => Promise<void>,
	verifyTimeoutMs = 95_000,
) {
	const started = performance.now();
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const daemon = await OrgDaemon.create();
	let writer: FileHandle | undefined;
	let release = async (): Promise<void> => undefined;
	const requests: Promise<Reply>[] = [];
	try {
		const fixture = await Fixture.createIdentity(daemon);
		const user = fixture.user("alice");
		const issued = await connector(daemon, user.session, user.deviceId, user.agentId, harness);
		const sessionKey = `overlap-${harness}`;
		success(
			await request(daemon.origin, "/api/hooks/session-start", issued.credential, "POST", {
				agentId: user.agentId,
				sessionKey,
				harness,
			}),
			"session start",
		);
		const path = join(resolveWorkspaceLayout(daemon.workspace).transcripts, harness, "transcript.jsonl");
		await mkdir(dirname(path), { recursive: true });
		success(
			await request(daemon.origin, "/api/hooks/stop", issued.credential, "POST", {
				agentId: user.agentId,
				sessionKey: "warmup",
				harness,
				lastAssistantMessage: "Warmup evidence.",
			}),
			"warm canonical history",
		);
		const prefix = await readFile(path, "utf8");
		await rm(path);
		const fifo = Bun.spawn(["mkfifo", "-m", "600", path], { stderr: "pipe" });
		assert.equal(await fifo.exited, 0, await new Response(fifo.stderr).text());
		release = async () => {
			if (!writer) return;
			const file = writer;
			writer = undefined;
			try {
				await rm(path);
				await writeFile(path, prefix);
			} finally {
				await file.close();
			}
		};
		writer = await open(path, constants.O_RDWR | constants.O_NONBLOCK);
		await writer.write(prefix);
		let stoppedResult: Reply | undefined;
		const stopped = request(daemon.origin, "/api/hooks/stop", issued.credential, "POST", {
			agentId: user.agentId,
			sessionKey,
			harness,
			lastAssistantMessage: "Cerulean previous answer.",
		}).then((reply) => {
			stoppedResult = reply;
			return reply;
		});
		requests.push(stopped);
		void Promise.allSettled([stopped]);
		await until(
			async () => {
				if (stoppedResult) throw new Error(`Stop settled before FIFO: ${JSON.stringify(stoppedResult.body)}`);
				try {
					const owner = record(JSON.parse(await readFile(join(`${path}.lock`, "owner.json"), "utf8")));
					return owner.pid === daemon.child?.pid;
				} catch (error) {
					if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
					throw error;
				}
			},
			"Stop capture holds the owned transcript lock",
			5_000,
		);
		await Promise.race([
			verify({
				daemon,
				agentId: user.agentId,
				sessionKey,
				harness,
				credential: issued.credential,
				viewer: user.session,
				path,
				stopped,
				requests,
				release,
			}),
			new Promise<never>((_resolve, reject) => {
				deadlineTimer = setTimeout(
					() => reject(new Error("Blocked capture fixture deadline exceeded")),
					Math.min(verifyTimeoutMs, Math.max(0, 95_000 - (performance.now() - started))),
				);
			}),
		]);
	} catch (error) {
		const diagnostic = `${daemon.stdout}\n${daemon.stderr}`
			.split("\n")
			.filter((line) => /Prompt transcript admission|Transcript capture job|transcript upsert|Stop hook/.test(line))
			.join("\n")
			.replace(/[A-Za-z0-9_-]{24,}/g, "[REDACTED]");
		throw new Error(`${error instanceof Error ? error.message : String(error)}\n${diagnostic}`, { cause: error });
	} finally {
		clearTimeout(deadlineTimer);
		try {
			await release();
		} finally {
			try {
				await daemon.dispose();
			} finally {
				await Promise.allSettled(requests);
			}
		}
	}
}

for (const mode of ["cleanup failure", "deadline"] as const) {
	test(`blocked capture reaps its process group on ${mode}`, async () => {
		let owned: OrgDaemon | undefined;
		let pid: number | undefined;
		try {
			await assert.rejects(
				withBlockedCapture(
					"codex",
					async (capture) => {
						owned = capture.daemon;
						pid = capture.daemon.child?.pid;
						if (mode === "cleanup failure") await rm(capture.path);
						else await Bun.sleep(100);
					},
					mode === "deadline" ? 25 : 95_000,
				),
			);
			assert(owned && pid);
			assert.equal(owned.child, undefined, "A cleanup failure must not skip process-group disposal");
			assert(owned.lastStoppedPids.includes(pid));
		} finally {
			await owned?.dispose();
		}
	}, 120_000);
}

function stop(capture: BlockedCapture, message: string): Promise<Reply> {
	const reply = request(capture.daemon.origin, "/api/hooks/stop", capture.credential, "POST", {
		agentId: capture.agentId,
		sessionKey: capture.sessionKey,
		harness: capture.harness,
		lastAssistantMessage: message,
	});
	capture.requests.push(reply);
	void Promise.allSettled([reply]);
	return reply;
}

async function records(capture: BlockedCapture) {
	return (await readFile(capture.path, "utf8"))
		.trim()
		.split("\n")
		.map((line) => record(JSON.parse(line)))
		.filter((line) => line.session_key === capture.sessionKey);
}

for (const harness of ["claude-code", "codex"]) {
	test(`${harness} prompt recall completes while Stop capture is blocked and both turns survive`, async () => {
		await withBlockedCapture(harness, async (capture) => {
			const prompts: string[] = [];
			let fastest = Number.POSITIVE_INFINITY;
			while (fastest >= LOCK_TIMEOUT_MS && prompts.length < 20) {
				const userPrompt = `Amber telescope question ${prompts.length + 1}?`;
				prompts.push(userPrompt);
				const started = performance.now();
				const prompted = request(capture.daemon.origin, "/api/hooks/user-prompt-submit", capture.credential, "POST", {
					agentId: capture.agentId,
					sessionKey: capture.sessionKey,
					harness,
					userPrompt,
				});
				capture.requests.push(prompted);
				success(await prompted, "nonblocking prompt recall");
				fastest = Math.min(fastest, performance.now() - started);
			}
			assert(fastest < LOCK_TIMEOUT_MS, `Prompt recall waits for the blocked capture: fastest reply ${fastest}ms`);
			await capture.release();
			assert.equal(success(await capture.stopped, "Stop capture").recorded, true);
			let observed: unknown;
			await until(async () => {
				const reply = await request(
					capture.daemon.origin,
					`/api/sessions/${capture.sessionKey}/transcript?agent_id=${capture.agentId}`,
					capture.viewer,
				);
				observed = reply.body;
				if (reply.status !== 200) return false;
				const content = text(record(reply.body).content);
				return ["Cerulean previous answer.", ...prompts].every((turn) => content.includes(turn));
			}, "durable overlapped turns").catch(async (error) => {
				throw new Error(
					`${String(error)}; projection=${JSON.stringify(observed)}; canonical=${JSON.stringify(await records(capture))}`,
					{ cause: error },
				);
			});
			const lines = await records(capture);
			assert.deepEqual(
				lines.map((line) => line.content),
				["Cerulean previous answer.", ...prompts],
			);
			assert(lines.every((line) => line.agent_id === capture.agentId && line.session_key === capture.sessionKey));
		});
	}, 120_000);
}

test("real owner queue refuses genuine saturation and commits every admitted Stop", async () => {
	await withBlockedCapture("codex", async (capture) => {
		const pending: Promise<Reply>[] = [];
		for (let index = 1; index < TRANSCRIPT_CAPTURE_SESSION_LIMIT; index++) {
			pending.push(stop(capture, `Queued answer ${index}.`));
			await Bun.sleep(15);
		}
		const rejected = await stop(capture, "Must not be captured.");
		assert.equal(rejected.status, 503);
		assert.equal(record(rejected.body).reason, "transcript_capture_queue_full");
		assert.equal(record(rejected.body).retryable, true);
		assert.equal(rejected.headers.get("retry-after"), "1");
		await capture.release();
		for (const reply of await Promise.all([capture.stopped, ...pending])) {
			assert.equal(success(reply, "admitted capture").recorded, true);
		}
		const lines = await records(capture);
		assert.equal(lines.length, TRANSCRIPT_CAPTURE_SESSION_LIMIT);
		assert.equal(lines[0]?.content, "Cerulean previous answer.");
		assert.deepEqual(
			lines
				.slice(1)
				.map((line) => line.content)
				.sort(),
			Array.from({ length: TRANSCRIPT_CAPTURE_SESSION_LIMIT - 1 }, (_, index) => `Queued answer ${index + 1}.`).sort(),
		);
		assert.equal(new Set(lines.map((line) => line.seq)).size, TRANSCRIPT_CAPTURE_SESSION_LIMIT);
	});
}, 120_000);

test("A21 does not coalesce different queued snapshots merely because their byte counts match", async () => {
	await withBlockedCapture("codex", async (capture) => {
		const transport = new NodeTransport(
			await resolveTarget({
				flagUrl: capture.daemon.origin,
				flagKey: capture.credential.bearer,
				env: capture.daemon.env,
			}),
			{ env: capture.daemon.env, retries: 0, hookLifecycle: codexHookLifecycle },
		);
		const first = "Assistant: Cerulean previous answer.\nUser: snapshot alpha.";
		const second = "Assistant: Cerulean previous answer.\nUser: snapshot bravo.";
		assert.equal(Buffer.byteLength(first), Buffer.byteLength(second));
		for (const transcript of [first, second]) {
			const receipt = await transport.request<Record<string, unknown>>("POST", "/api/hooks/session-end", {
				nativeHookEvent: "Stop",
				body: { harness: "codex", agentId: capture.agentId, sessionKey: capture.sessionKey, transcript },
			});
			assert.equal(receipt.queued, true);
		}
		await capture.release();
		success(await capture.stopped, "initial Stop");
		await until(async () => {
			const reply = await request(
				capture.daemon.origin,
				`/api/sessions/${capture.sessionKey}/transcript?agent_id=${capture.agentId}`,
				capture.viewer,
			);
			return reply.status === 200 && record(reply.body).content === second;
		}, "latest same-sized snapshot is durably captured");
		assert.deepEqual(
			(await records(capture)).map((line) => line.content),
			["Cerulean previous answer.", "snapshot bravo."],
		);
	});
}, 120_000);

test("a deadline firing while queued returns retryable 503 without a late capture", async () => {
	await withBlockedCapture("codex", async (capture) => {
		const expired = await stop(capture, "Deadline retry answer.");
		assert.equal(expired.status, 503);
		assert.equal(record(expired.body).reason, "transcript_capture_queue_deadline");
		assert.equal(record(expired.body).retryable, true);
		assert.equal(expired.headers.get("retry-after"), "1");
		await capture.release();
		success(await capture.stopped, "first capture");
		assert.deepEqual(
			(await records(capture)).map((line) => line.content),
			["Cerulean previous answer."],
		);
		assert.equal(success(await stop(capture, "Deadline retry answer."), "retried capture").recorded, true);
		assert.deepEqual(
			(await records(capture)).map((line) => line.content),
			["Cerulean previous answer.", "Deadline retry answer."],
		);
	});
}, 120_000);
test("clear waits for an admitted prompt from the preceding session", async () => {
	await withBlockedCapture("codex", async (capture) => {
		success(
			await request(capture.daemon.origin, "/api/hooks/user-prompt-submit", capture.credential, "POST", {
				agentId: capture.agentId,
				sessionKey: capture.sessionKey,
				harness: capture.harness,
				userPrompt: "Amber telescope next question?",
			}),
			"admitted preceding prompt",
		);
		const body = {
			agentId: capture.agentId,
			sessionKey: `${capture.sessionKey}-clear`,
			harness: capture.harness,
			source: "clear",
		};
		const early = await request(capture.daemon.origin, "/api/hooks/session-start", capture.credential, "POST", body);
		assert.equal(early.status, 503, "Clear must not report completion ahead of preceding admitted evidence");
		assert.equal(record(early.body).reason, "transcript_capture_queue_deadline");
		assert.equal(early.headers.get("retry-after"), "1");
		await capture.release();
		success(await capture.stopped, "preceding Stop");
		success(
			await request(capture.daemon.origin, "/api/hooks/session-start", capture.credential, "POST", body),
			"retried clear",
		);
		const sessions = success(
			await request(capture.daemon.origin, `/api/sessions?agent_id=${capture.agentId}`, capture.viewer),
			"completed sessions",
		);
		assert(Array.isArray(sessions.sessions));
		const previous = sessions.sessions.map(record).find((session) => session.key === capture.sessionKey);
		assert(previous);
		assert.equal(previous.status, "stored");
		assert.deepEqual(
			(await records(capture)).map((line) => line.content),
			["Cerulean previous answer.", "Amber telescope next question?"],
		);
	});
}, 120_000);
