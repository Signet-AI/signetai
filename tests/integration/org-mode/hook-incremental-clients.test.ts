import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, readdir, rm, writeFile } from "node:fs/promises";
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
		const declarations: { baseOffset: number; totalBytes: number }[] = [];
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
		try {
			const fixture = await Fixture.createIdentity(daemon),
				user = fixture.user("alice");
			const env = { HOME: join(daemon.root, "caller") };
			const target = await resolveTarget({
				flagUrl: proxy.url.origin,
				flagKey: user.connector.bearer,
				harness: "codex",
				env,
			});
			const client = () => new NodeTransport(target, { env, retries: 0, timeoutMs: 60_000 });
			const file = join(daemon.root, "incremental-client.txt"),
				session = "ts-snapshot-client";
			const first = "User: violet telescope first.\nAssistant: noted.";
			const delta = "\nUser: amber constellation follows.\nAssistant: retained.";
			await writeFile(file, first);
			const capture = async (
				transport: NodeTransport,
				boundary: "turn" | "final" = "turn",
			): Promise<Record<string, unknown>> => {
				const body = { agentId: user.agentId, harness: "codex", sessionKey: session, boundary, transcriptPath: file };
				if (runtime === "typescript")
					return transport.request<Record<string, unknown>>("POST", "/api/hooks/session-end", { body });
				const child = Bun.spawn(
					[
						"python",
						"-c",
						"import json,sys;from signet_transport import NodeTransport,resolve_target;c=NodeTransport(resolve_target(harness='codex'),retries=0,timeout=60);print(json.dumps(c.request('POST','/api/hooks/session-end',json.load(sys.stdin),timeout=60)))",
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
		} finally {
			proxy.stop(true);
			await daemon.dispose();
		}
	}, 180_000);
}
