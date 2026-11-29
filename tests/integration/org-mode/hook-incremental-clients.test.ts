import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { NodeTransport, resolveTarget } from "../../../libs/sdk/src/node";
import { OrgDaemon, repo } from "./daemon";
import { Fixture } from "./fixture";
import { deriveClaim } from "./graph";
import { record, request, until } from "./http";

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

for (const runtime of ["typescript", "python"] as const) {
	test(`${runtime} snapshot client sends deltas, resumes a lost acknowledgment, and replaces compacted evidence`, async () => {
		const daemon = await OrgDaemon.create();
		let bytes = 0,
			loseAck = false;
		let pressure: "none" | "full" | "recover" = "none";
		const pressureAttempts: number[] = [];
		const declarations: { baseOffset: number; totalBytes: number }[] = [];
		let stopProxy: (() => void) | undefined;
		try {
			const proxy = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(incoming) {
					const url = new URL(incoming.url),
						body = ["GET", "HEAD"].includes(incoming.method) ? undefined : new Uint8Array(await incoming.arrayBuffer());
					if (url.pathname === "/api/hooks/session-end/uploads" && incoming.method === "POST" && body) {
						const value = record(JSON.parse(new TextDecoder().decode(body)));
						if (typeof value.baseOffset !== "number" || typeof value.totalBytes !== "number")
							throw new Error("Missing snapshot declaration bounds");
						declarations.push({ baseOffset: value.baseOffset, totalBytes: value.totalBytes });
					}
					if (incoming.method === "PATCH" && url.pathname.startsWith("/api/hooks/session-end/uploads/"))
						bytes += body?.length ?? 0;
					if (pressure !== "none" && incoming.method === "POST" && url.pathname === "/api/hooks/session-end") {
						pressureAttempts.push(performance.now());
						if (pressure === "full" || pressureAttempts.length <= 2)
							return Response.json(
								{ error: "Capture queue full", reason: "transcript_capture_queue_full", retryable: true },
								{ status: 503, headers: { "Retry-After": "1" } },
							);
					}
					const headers = new Headers(incoming.headers);
					headers.delete("host");
					const response = await fetch(`${daemon.origin}${url.pathname}${url.search}`, {
						method: incoming.method,
						headers,
						body,
						redirect: "manual",
					});
					if (loseAck && incoming.method === "POST" && url.pathname === "/api/hooks/session-end" && response.ok) {
						loseAck = false;
						await response.arrayBuffer();
						return Response.json({ error: "Fixture dropped a committed acknowledgment" }, { status: 503 });
					}
					return response;
				},
			});
			stopProxy = () => proxy.stop(true);
			const fixture = await Fixture.createIdentity(daemon),
				user = fixture.user("alice");
			const env = { HOME: join(daemon.root, "caller") };
			const target = await resolveTarget({
				flagUrl: proxy.url.origin,
				flagKey: user.connector.bearer,
				harness: "codex",
				env,
			});
			const client = (retries = 0) => new NodeTransport(target, { env, retries, retryDelayMs: 0, timeoutMs: 60_000 });
			const file = join(daemon.root, "incremental-client.txt"),
				session = "ts-snapshot-client";
			const first = "User: violet telescope first.\nAssistant: noted.";
			const delta = "\nUser: amber constellation follows.\nAssistant: retained.";
			await writeFile(file, first);
			const pythonCall = async (
				body: object,
				action: "capture" | "flush",
				retries: number,
			): Promise<Record<string, unknown>> => {
				const child = Bun.spawn(
					[
						"python",
						"-c",
						"import json,sys;from signet_transport import NodeTransport,resolve_target;c=NodeTransport(resolve_target(harness='codex'),retries=int(sys.argv[1]),retry_delay=0,timeout=60);print(json.dumps(c.flush(force=True) if sys.argv[2]=='flush' else c.request('POST','/api/hooks/session-end',json.load(sys.stdin),timeout=60)))",
						String(retries),
						action,
					],
					{
						cwd: repo,
						env: {
							...daemon.env,
							...env,
							SIGNET_DAEMON_URL: proxy.url.origin,
							SIGNET_API_KEY: user.connector.bearer,
							PYTHONPATH: join(repo, "integrations/hermes-agent/connector/hermes-plugin"),
						},
						stdin: new Blob([JSON.stringify(body)]),
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [stdout, stderr, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				assert.equal(code, 0, stderr);
				return record(JSON.parse(stdout));
			};
			const capture = async (
				transport: NodeTransport,
				boundary: "turn" | "final" = "turn",
				retries = 0,
				sessionKey = session,
				transcriptPath = file,
			): Promise<Record<string, unknown>> => {
				const body = { agentId: user.agentId, harness: "codex", sessionKey, boundary, transcriptPath };
				if (runtime === "typescript")
					return transport.request<Record<string, unknown>>("POST", "/api/hooks/session-end", { body });
				return pythonCall(body, "capture", retries);
			};
			const initial = await capture(client());
			assert.equal(initial.queued, true);
			assert.equal(initial.transcriptOffset, Buffer.byteLength(first));
			assert.deepEqual(declarations.at(-1), { baseOffset: 0, totalBytes: Buffer.byteLength(first) });
			assert.equal(bytes, Buffer.byteLength(first));
			await appendFile(file, delta);
			const beforeDelta = bytes;
			const second = await capture(client());
			assert.equal(second.transcriptSha256, sha(first + delta));
			assert.equal(bytes - beforeDelta, Buffer.byteLength(delta));
			assert.deepEqual(declarations.at(-1), {
				baseOffset: Buffer.byteLength(first),
				totalBytes: Buffer.byteLength(delta),
			});

			const beforeDuplicates = bytes;
			const duplicates = await Promise.all([capture(client()), capture(client())]);
			assert.deepEqual(duplicates[0], duplicates[1]);
			assert.equal(bytes, beforeDuplicates);
			const third = "\nUser: durable café comet acknowledgment.\nAssistant: committed.";
			await appendFile(file, third);
			const crashed = client();
			loseAck = true;
			await assert.rejects(capture(crashed));
			assert.equal((await crashed.outbox.status()).pending, 1);
			const beforeResume = bytes,
				resumed = client();
			assert.equal((await resumed.flush({ force: true })).state, "complete");
			assert.equal((await resumed.outbox.status()).pending, 0);
			assert.equal(bytes, beforeResume, "Already uploaded bytes must not be retransmitted after acknowledgment loss");
			const stateDirectory = join(resumed.outbox.directory, ".transcript-snapshots");
			const states = await readdir(stateDirectory);
			assert.equal(states.length, 1);
			const stateFile = states[0];
			assert(stateFile);
			await rm(join(stateDirectory, stateFile));
			const complete = first + delta + third,
				beforeMissing = bytes;
			await capture(client());
			assert.equal(bytes - beforeMissing, Buffer.byteLength(complete));
			assert.deepEqual(declarations.at(-1), { baseOffset: 0, totalBytes: Buffer.byteLength(complete) });
			const corruptTail = "\nUser: golden comet follows corruption.\nAssistant: durable.";
			await appendFile(file, corruptTail);
			await writeFile(join(stateDirectory, stateFile), '{"version":1');
			const beforeCorrupt = bytes;
			await capture(client());
			assert.equal(bytes - beforeCorrupt, Buffer.byteLength(complete + corruptTail));
			assert.deepEqual(declarations.at(-1), { baseOffset: 0, totalBytes: Buffer.byteLength(complete + corruptTail) });
			const rewritten = "User: violet telescope now preserves a compacted ruby comet.\nAssistant: confirmed.";
			await writeFile(file, rewritten);
			const beforeRewrite = declarations.length;
			const replacement = await capture(client());
			assert.equal(replacement.transcriptSha256, sha(rewritten));
			assert.equal(
				declarations.length - beforeRewrite,
				2,
				"Compaction must take the typed mismatch and one full-snapshot retry",
			);
			assert.deepEqual(declarations.at(-1), { baseOffset: 0, totalBytes: Buffer.byteLength(rewritten) });
			const beforeFinal = bytes;
			const finalized = await capture(client(), "final");
			assert.equal(finalized.transcriptOffset, Buffer.byteLength(rewritten));
			assert.equal(bytes, beforeFinal, "A zero-delta final must not resend the complete transcript");
			await until(
				async () => {
					const response = await request(
						daemon.origin,
						`/api/sessions/${session}/transcript?agent_id=${user.agentId}`,
						user.session,
					);
					return response.status === 200 && record(response.body).content === rewritten;
				},
				"Complete compacted evidence in its exact agent/session",
				60_000,
			);
			await deriveClaim(
				fixture,
				user.agentId,
				session,
				"violet telescope now preserves a compacted ruby comet.",
				"violet telescope",
				"violet telescope now preserves a compacted ruby comet.",
				"transcript",
			);
			const recall = await client().request<Record<string, unknown>>("POST", "/api/hooks/user-prompt-submit", {
				body: {
					agentId: user.agentId,
					harness: "codex",
					sessionKey: `${session}-next`,
					userMessage: "What does the violet telescope preserve about the ruby comet?",
				},
			});
			assert(typeof recall.dynamicContext === "string" && recall.dynamicContext.includes("ruby comet"));
			const acknowledgedDirectory = join(client().outbox.directory, ".transcript-snapshots");
			const pressureSession = "pressure-snapshot-client";
			const pressureFile = join(daemon.root, "pressure-client.txt");
			const pressureSeed = "User: pressure seed.\nAssistant: ready.";
			const priorStates = await readdir(acknowledgedDirectory);
			await writeFile(pressureFile, pressureSeed);
			await capture(client(), "turn", 0, pressureSession, pressureFile);
			const acknowledgedName = (await readdir(acknowledgedDirectory)).find((name) => !priorStates.includes(name));
			assert(acknowledgedName);
			const acknowledgedPath = join(acknowledgedDirectory, acknowledgedName);
			const acknowledgedBeforePressure = await readFile(acknowledgedPath, "utf8");
			const pressureTail = "\nUser: preserve unacknowledged pressure evidence.\nAssistant: waiting.";
			await appendFile(pressureFile, pressureTail);
			pressure = "full";
			const pressured = client(2);
			await assert.rejects(capture(pressured, "turn", 2, pressureSession, pressureFile));
			assert.equal(pressureAttempts.length, 3, "Pressure retries must be bounded to two retries");
			assert.equal(
				await readFile(acknowledgedPath, "utf8"),
				acknowledgedBeforePressure,
				"A retryable failure must leave the acknowledged prefix unchanged",
			);
			assert.equal((await pressured.outbox.status()).pending, 1);
			for (let index = 1; index < pressureAttempts.length; index++)
				assert(
					(pressureAttempts[index] ?? 0) - (pressureAttempts[index - 1] ?? 0) >= 990,
					"The shared transport must honor Retry-After instead of immediately filling the owner queue again",
				);
			pressure = "recover";
			pressureAttempts.length = 0;
			const recoveredPressure =
				runtime === "typescript" ? await client(2).flush({ force: true }) : await pythonCall({}, "flush", 2);
			assert.equal(recoveredPressure.state, "complete");
			assert.equal(pressureAttempts.length, 3);
			const acknowledgedAfterPressure = record(JSON.parse(await readFile(acknowledgedPath, "utf8")));
			assert.equal(acknowledgedAfterPressure.offset, Buffer.byteLength(pressureSeed + pressureTail));
			assert.equal(acknowledgedAfterPressure.sha256, sha(pressureSeed + pressureTail));
			assert.equal((await client().outbox.status()).pending, 0);
			pressure = "none";
		} finally {
			try {
				stopProxy?.();
			} finally {
				await daemon.dispose();
			}
		}
	}, 180_000);
}

for (const runtime of ["typescript", "python"] as const) {
	test(`${runtime} snapshot client resumes closed hidden-context sessions and stops on closed rewrites`, async () => {
		const daemon = await OrgDaemon.create();
		const declarations: { baseOffset: number; totalBytes: number }[] = [];
		const deliveries: number[] = [];
		let stopProxy: (() => void) | undefined;
		try {
			const proxy = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(incoming) {
					const url = new URL(incoming.url),
						body = ["GET", "HEAD"].includes(incoming.method) ? undefined : new Uint8Array(await incoming.arrayBuffer());
					if (url.pathname === "/api/hooks/session-end/uploads" && incoming.method === "POST" && body) {
						const value = record(JSON.parse(new TextDecoder().decode(body)));
						if (typeof value.baseOffset !== "number" || typeof value.totalBytes !== "number")
							throw new Error("Missing snapshot declaration bounds");
						declarations.push({ baseOffset: value.baseOffset, totalBytes: value.totalBytes });
					}
					if (incoming.method === "POST" && url.pathname === "/api/hooks/session-end") deliveries.push(1);
					const headers = new Headers(incoming.headers);
					headers.delete("host");
					return fetch(`${daemon.origin}${url.pathname}${url.search}`, {
						method: incoming.method,
						headers,
						body,
						redirect: "manual",
					});
				},
			});
			stopProxy = () => proxy.stop(true);
			const fixture = await Fixture.createIdentity(daemon),
				user = fixture.user("alice");
			const env = { HOME: join(daemon.root, "caller") };
			const target = await resolveTarget({
				flagUrl: proxy.url.origin,
				flagKey: user.connector.bearer,
				harness: "codex",
				env,
			});
			const client = () => new NodeTransport(target, { env, retries: 0, retryDelayMs: 0, timeoutMs: 60_000 });
			const file = join(daemon.root, "closed-client.txt"),
				session = `${runtime}-closed-client`;
			const capture = async (boundary: "turn" | "final"): Promise<Record<string, unknown>> => {
				const body = { agentId: user.agentId, harness: "codex", sessionKey: session, boundary, transcriptPath: file };
				if (runtime === "typescript") {
					const transport = client();
					try {
						return { ok: true, value: await transport.request("POST", "/api/hooks/session-end", { body }) };
					} catch (error) {
						const failure = record(error);
						return { ok: false, status: failure.status, body: failure.body };
					} finally {
						assert.equal((await transport.outbox.status()).pending, 0);
					}
				}
				const child = Bun.spawn(
					[
						"python",
						"-c",
						"import json,sys;from signet_transport import NodeTransport,resolve_target,SignetApiError\nc=NodeTransport(resolve_target(harness='codex'),retries=0,retry_delay=0,timeout=60)\ntry: r={'ok':True,'value':c.request('POST','/api/hooks/session-end',json.load(sys.stdin),timeout=60)}\nexcept SignetApiError as e: r={'ok':False,'status':e.status,'body':e.body}\nassert c.outbox.status()['pending']==0\nprint(json.dumps(r))",
					],
					{
						cwd: repo,
						env: {
							...daemon.env,
							...env,
							SIGNET_DAEMON_URL: proxy.url.origin,
							SIGNET_API_KEY: user.connector.bearer,
							PYTHONPATH: join(repo, "integrations/hermes-agent/connector/hermes-plugin"),
						},
						stdin: new Blob([JSON.stringify(body)]),
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [stdout, stderr, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				assert.equal(code, 0, stderr);
				return record(JSON.parse(stdout));
			};
			const evidence = async () =>
				record(
					(await request(daemon.origin, `/api/sessions/${session}/transcript?agent_id=${user.agentId}`, user.session))
						.body,
				);
			const hidden =
				'User: closed client question\n<signet-memory source="x">CLIENTCANARY913 recall</signet-memory>\nAssistant: closed client answer\n';
			await writeFile(file, hidden);
			assert.equal(record((await capture("final")).value).queued, true);
			await until(async () => (await evidence()).completedAt !== null, "closed client final committed", 60_000);
			const resumed = "User: resumed client turn\nAssistant: appended\n";
			await appendFile(file, resumed);
			const beforeResume = declarations.length;
			const turn = await capture("turn");
			assert.equal(turn.ok, true, JSON.stringify(turn));
			assert.equal(record(turn.value).transcriptSha256, sha(hidden + resumed));
			assert.deepEqual(declarations.slice(beforeResume), [
				{ baseOffset: Buffer.byteLength(hidden), totalBytes: Buffer.byteLength(resumed) },
				{ baseOffset: 0, totalBytes: Buffer.byteLength(hidden + resumed) },
			]);
			await until(
				async () => String((await evidence()).content).endsWith("User: resumed client turn\nAssistant: appended"),
				"resumed client evidence",
				60_000,
			);
			const resumedFinal = await capture("final");
			assert.equal(resumedFinal.ok, true, JSON.stringify(resumedFinal));
			await until(async () => (await evidence()).completedAt !== null, "resumed client final committed", 60_000);
			const stored = await evidence();
			assert.doesNotMatch(String(stored.content), /CLIENTCANARY/);
			const acknowledged = async () => {
				const states: string[] = [];
				const walk = async (path: string): Promise<void> => {
					for (const entry of await readdir(path, { withFileTypes: true })) {
						const child = join(path, entry.name);
						if (entry.isDirectory()) await walk(child);
						else if (path.endsWith(".transcript-snapshots")) states.push(await readFile(child, "utf8"));
					}
				};
				await walk(env.HOME);
				return states.sort();
			};
			const ackBeforeRewrite = await acknowledged();
			assert.equal(ackBeforeRewrite.length, 1);
			await writeFile(file, "User: closed client question\nAssistant: rewritten answer\n");
			const beforeRewrite = { declarations: declarations.length, deliveries: deliveries.length };
			const refusedFinal = await capture("final");
			assert.equal(refusedFinal.ok, false);
			assert.equal(refusedFinal.status, 409);
			assert.equal(record(refusedFinal.body).reason, "transcript_rewrite_on_closed_session");
			assert.equal(declarations.length - beforeRewrite.declarations, 2);
			assert.deepEqual(declarations.at(-1), {
				baseOffset: 0,
				totalBytes: Buffer.byteLength("User: closed client question\nAssistant: rewritten answer\n"),
			});
			assert.equal(deliveries.length - beforeRewrite.deliveries, 1);
			const refusedTurn = await capture("turn");
			assert.equal(refusedTurn.ok, false);
			assert.equal(refusedTurn.status, 409);
			assert.equal(record(refusedTurn.body).reason, "session_closed");
			assert.equal(declarations.length - beforeRewrite.declarations, 3);
			assert.equal(deliveries.length - beforeRewrite.deliveries, 1);
			assert.deepEqual(await acknowledged(), ackBeforeRewrite);
			assert.deepEqual(await evidence(), stored);
		} finally {
			try {
				stopProxy?.();
			} finally {
				await daemon.dispose();
			}
		}
	}, 180_000);
}
