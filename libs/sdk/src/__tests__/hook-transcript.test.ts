import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeTransport, resolveTarget } from "../node";
import { captureHookTranscript } from "../node/hook-transcript";
import golden from "../../../../tests/fixtures/local-hook-path-wire.json";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "hook-wire-"));
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

for (const hook of ["user-prompt-submit", "pre-compaction", "session-checkpoint-extract"]) {
	test(`remote ${hook} captures caller transcript bytes and strips both path spellings`, async () => {
		const transcript = "User: cerulean otters retain café evidence.\nAssistant: preserved.\n";
		const path = join(home, "transcript.txt");
		await writeFile(path, transcript);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				return Response.json(await req.json());
			},
		});
		try {
			const target = await resolveTarget({ flagUrl: server.url.origin, flagKey: "fixture-key", env: { HOME: home } });
			const transport = new NodeTransport(target, { env: { HOME: home }, retries: 0 });
			for (const spelling of ["transcriptPath", "transcript_path"]) {
				const result = await transport.request<Record<string, unknown>>("POST", `/api/hooks/${hook}`, {
					body: { harness: "codex", agentId: "agent-a", sessionKey: "session-a", [spelling]: path },
				});
				expect(result.transcriptPath).toBeUndefined();
				expect(result.transcript_path).toBeUndefined();
				expect(result.transcript).toBe(transcript);
				if (hook === "pre-compaction") expect(result.sessionContext).toContain(transcript);
			}
		} finally {
			server.stop(true);
		}
	});
}

const limit = 4 * 1024 * 1024;

for (const hook of ["user-prompt-submit", "pre-compaction", "session-checkpoint-extract"]) {
	test(`remote ${hook} over the inline limit sends the hook without transcript bytes`, async () => {
		const path = join(home, "transcript.txt");
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				return Response.json(await req.json());
			},
		});
		try {
			const target = await resolveTarget({ flagUrl: server.url.origin, flagKey: "fixture-key", env: { HOME: home } });
			const transport = new NodeTransport(target, { env: { HOME: home }, retries: 0 });
			const send = (spelling: string) =>
				transport.request<Record<string, unknown>>("POST", `/api/hooks/${hook}`, {
					body: { harness: "codex", agentId: "agent-a", sessionKey: "session-a", [spelling]: path },
				});
			await writeFile(path, "x".repeat(limit));
			expect((await send("transcriptPath")).transcript).toHaveLength(limit);
			await writeFile(path, "x".repeat(limit + 1));
			for (const spelling of ["transcriptPath", "transcript_path"])
				expect(await send(spelling)).toEqual({
					harness: "codex",
					agentId: "agent-a",
					sessionKey: "session-a",
					transcriptOmitted: "inline_limit",
				});
		} finally {
			server.stop(true);
		}
	});
}

test("pre-compaction over the inline limit keeps its session context", async () => {
	const path = join(home, "transcript.txt");
	await writeFile(path, "x".repeat(limit + 1));
	expect(
		await captureHookTranscript("/api/hooks/pre-compaction", {
			harness: "codex",
			sessionKey: "session-a",
			sessionContext: "existing context",
			transcriptPath: path,
		}),
	).toEqual({
		harness: "codex",
		sessionKey: "session-a",
		sessionContext: "existing context",
		transcriptOmitted: "inline_limit",
	});
});

for (const hook of ["session-end", "stop", "session-start"]) {
	test(`${hook} without an upload still refuses a transcript over the inline limit`, async () => {
		const path = join(home, "transcript.txt");
		await writeFile(path, "x".repeat(limit + 1));
		await expect(
			captureHookTranscript(`/api/hooks/${hook}`, { harness: "codex", sessionKey: "session-a", transcriptPath: path }),
		).rejects.toMatchObject({ code: "transcript_capture_deferred" });
	});
}

test.each(["local", "team", "hybrid", "404", "500"])(
	"same-host %s hook path payloads match the pinned baseline without preflight",
	async (mode) => {
		const seen: Record<string, string> = {};
		let preflights = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				if (path === "/api/auth/methods") {
					preflights++;
					return Response.json({ mode }, { status: mode === "404" || mode === "500" ? Number(mode) : 200 });
				}
				seen[path] = await req.text();
				return Response.json({ ok: true });
			},
		});
		try {
			const target = await resolveTarget({
				flagUrl: server.url.origin,
				env: { HOME: home },
				keyring: {
					get: async () => ({ state: "unavailable" as const }),
					set: async () => ({ state: "unavailable" as const }),
				},
			});
			const transport = new NodeTransport(target, { env: { HOME: home }, retries: 0 });
			for (const path of Object.keys(golden.requests))
				await transport.request("POST", path, {
					body: {
						harness: "claude-code",
						sessionKey: "golden-session",
						agentId: "golden-agent",
						transcriptPath: "/host/session.jsonl",
						userMessage: "golden café prompt",
						sessionContext: "existing context",
					},
				});
			expect(seen).toEqual(golden.requests);
			expect(preflights).toBe(0);
		} finally {
			server.stop(true);
		}
	},
);

for (const [status, denial] of [
	[403, { error: "host operation is local only", reason: "host_operation_local_only" }],
	[400, { error: "Provide transcriptUpload instead of transcript or transcriptPath" }],
] as const) {
	for (const hook of ["session-end", "user-prompt-submit"]) {
		test(`same-host ${hook} retries a ${status} path denial once with caller bytes`, async () => {
			const transcript = "User: local fallback preserves evidence\nAssistant: kept\n";
			const path = join(home, "transcript.txt");
			await writeFile(path, transcript);
			const calls: string[] = [];
			const bodies: unknown[] = [];
			const uploadId = "11111111-1111-4111-8111-111111111111";
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(req) {
					const route = new URL(req.url).pathname;
					calls.push(`${req.method} ${route}`);
					if (route === "/api/auth/methods") return Response.json({ mode: "local" });
					if (req.method === "HEAD") return new Response(null);
					if (route === "/api/hooks/session-end/uploads")
						return Response.json({ uploadId, receivedBytes: 0, chunkBytes: 65536 }, { status: 201 });
					if (req.method === "PATCH") {
						expect(await req.text()).toBe(transcript);
						return Response.json({ receivedBytes: Buffer.byteLength(transcript) });
					}
					const body: unknown = await req.json();
					bodies.push(body);
					if (bodies.length === 1) return Response.json(denial, { status });
					return Response.json({
						queued: true,
						memoriesSaved: 0,
						transcriptCaptureJobId: "job",
						transcriptOffset: Buffer.byteLength(transcript),
						transcriptSha256: createHash("sha256").update(transcript).digest("hex"),
					});
				},
			});
			try {
				const target = await resolveTarget({
					flagUrl: server.url.origin,
					env: { HOME: home },
					keyring: {
						get: async () => ({ state: "unavailable" as const }),
						set: async () => ({ state: "unavailable" as const }),
					},
				});
				expect(target.remote).toBe(false);
				const transport = new NodeTransport(target, { env: { HOME: home }, retries: 0 });
				await transport.request("POST", `/api/hooks/${hook}`, {
					body: { agentId: "agent-a", sessionKey: "fallback", harness: "codex", transcriptPath: path },
				});
				expect(calls).not.toContain("GET /api/auth/methods");
				expect(calls.filter((call) => call === `POST /api/hooks/${hook}`)).toHaveLength(2);
				expect(bodies[0]).toEqual({
					agentId: "agent-a",
					sessionKey: "fallback",
					harness: "codex",
					transcriptPath: path,
				});
				if (hook === "session-end")
					expect(bodies[1]).toEqual({
						agentId: "agent-a",
						sessionKey: "fallback",
						harness: "codex",
						transcriptUpload: { uploadId },
					});
				else expect(bodies[1]).toEqual({ agentId: "agent-a", sessionKey: "fallback", harness: "codex", transcript });
			} finally {
				server.stop(true);
			}
		});
	}
}

test("same-host path denial falls back to bytes at most once", async () => {
	const path = join(home, "transcript.txt");
	await writeFile(path, "User: denied twice\n");
	let posts = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			if (new URL(req.url).pathname === "/api/auth/methods") return Response.json({ mode: "local" });
			posts++;
			await req.text();
			return Response.json(
				{ error: "host operation is local only", reason: "host_operation_local_only" },
				{ status: 403 },
			);
		},
	});
	try {
		const target = await resolveTarget({
			flagUrl: server.url.origin,
			env: { HOME: home },
			keyring: {
				get: async () => ({ state: "unavailable" as const }),
				set: async () => ({ state: "unavailable" as const }),
			},
		});
		const transport = new NodeTransport(target, { env: { HOME: home }, retries: 0 });
		await expect(
			transport.request("POST", "/api/hooks/user-prompt-submit", {
				body: { agentId: "agent-a", sessionKey: "twice", harness: "codex", transcriptPath: path },
			}),
		).rejects.toMatchObject({ status: 403 });
		expect(posts).toBe(2);
	} finally {
		server.stop(true);
	}
});
