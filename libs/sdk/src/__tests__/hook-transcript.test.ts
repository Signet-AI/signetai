import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeTransport, resolveTarget } from "../node";
import { captureHookTranscript } from "../node/hook-transcript";
import type { UploadState } from "../node/capture";
import golden from "../../../../tests/fixtures/local-hook-path-wire.json";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "hook-wire-"));
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

const limit = 4 * 1024 * 1024;

for (const hook of ["pre-compaction", "session-checkpoint-extract"]) {
	for (const mode of ["file", "inline", "local-inline"]) {
		const inline = mode !== "file";
		test(`remote ${hook} preserves UTF-8 bytes at and over the cap (${mode})`, async () => {
			const path = join(home, "transcript.txt");
			const uploadId = "11111111-1111-4111-8111-111111111111";
			let chunks: Buffer[] = [];
			let received = 0;
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(req) {
					if (req.method === "HEAD") return new Response(null);
					const route = new URL(req.url).pathname;
					if (route === "/api/hooks/session-end/uploads") {
						const body = await req.json();
						expect(body.boundary).toBe("turn");
						expect(body.totalBytes).toBe(limit + 1);
						chunks = [];
						received = 0;
						return Response.json({ uploadId, receivedBytes: 0, chunkBytes: 1024 * 1024 });
					}
					if (req.method === "PATCH") {
						const bytes = Buffer.from(await req.arrayBuffer());
						chunks.push(bytes);
						received += bytes.length;
						return Response.json({ receivedBytes: received });
					}
					return Response.json(await req.json());
				},
			});
			try {
				await fetch(server.url, { method: "HEAD" });
				const target = await resolveTarget({
					flagUrl: server.url.origin,
					...(mode === "local-inline" ? {} : { flagKey: "fixture-key" }),
					env: { HOME: home },
					keyring: { get: async () => ({ state: "unavailable" }), set: async () => ({ state: "unavailable" }) },
				});
				const transport = new NodeTransport(target, { env: { HOME: home }, retries: 0 });
				for (const extra of ["", "x"]) {
					const transcript = "é".repeat(limit / 2) + extra;
					await writeFile(path, transcript);
					for (const spelling of inline ? ["transcript"] : ["transcriptPath", "transcript_path"]) {
						const result = await transport.request<Record<string, unknown>>("POST", `/api/hooks/${hook}`, {
							body: {
								harness: "test",
								agentId: "agent-a",
								sessionKey: "session-a",
								sessionContext: "keep",
								[spelling]: inline ? transcript : path,
							},
						});
						expect(result.transcriptPath).toBeUndefined();
						expect(result.transcript_path).toBeUndefined();
						expect(result.transcriptOmitted).toBeUndefined();
						if (extra) {
							expect(result.transcriptUpload).toEqual({ uploadId });
							expect(result.transcript).toBeUndefined();
							expect(Buffer.concat(chunks).toString("utf8")).toBe(transcript);
							expect(result.sessionContext).toBe("keep");
						}
						if (!extra) {
							expect(result.transcript).toBe(transcript);
							if (hook === "pre-compaction" && mode !== "local-inline")
								expect(result.sessionContext).toBe(`keep\n\n${transcript}`);
						}
					}
				}
			} finally {
				await server.stop();
			}
		}, 30_000);
	}
}

test("checkpoint rejects a resumed file that shrank below the inline cap", async () => {
	const path = join(home, "changing.txt");
	await writeFile(path, "é".repeat(limit / 2) + "x");
	let state: UploadState | undefined;
	const remote: NonNullable<Parameters<typeof captureHookTranscript>[3]> = {
		checkpoint: async (next) => {
			state = next;
		},
		request: async (method) => {
			if (method === "POST")
				return { uploadId: "11111111-1111-4111-8111-111111111111", receivedBytes: 0, chunkBytes: 65536 };
			throw new Error("offline");
		},
	};
	const body = { harness: "openclaw", sessionKey: "changing", agentId: "agent-a", transcriptPath: path };
	await expect(captureHookTranscript("/api/hooks/session-checkpoint-extract", body, undefined, remote)).rejects.toThrow(
		"offline",
	);
	await writeFile(path, "User: changed");
	await expect(
		captureHookTranscript("/api/hooks/session-checkpoint-extract", body, undefined, { ...remote, state }),
	).rejects.toMatchObject({ code: "transcript_source_changed" });
});

test("prompt-submit never reads or sends a transcript", async () => {
	for (const body of [
		{ transcriptPath: "/does/not/exist", transcript_path: "/also/missing" },
		{ transcript: "é".repeat(limit) },
	]) {
		expect(
			await captureHookTranscript("/api/hooks/user-prompt-submit", {
				harness: "codex",
				sessionKey: "prompt",
				...body,
			}),
		).toEqual({ harness: "codex", sessionKey: "prompt" });
	}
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
				if (req.method === "HEAD") return new Response(null);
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
			const expected = { ...golden.requests };
			const prompt = "/api/hooks/user-prompt-submit";
			const body = JSON.parse(expected[prompt]);
			delete body.transcriptPath;
			expected[prompt] = JSON.stringify(body);
			expect(seen).toEqual(expected);
			expect(preflights).toBe(0);
		} finally {
			await server.stop();
		}
	},
);

for (const [status, denial] of [
	[403, { error: "host operation is local only", reason: "host_operation_local_only" }],
	[400, { error: "Provide transcriptUpload instead of transcript or transcriptPath" }],
] as const) {
	for (const hook of ["session-end", "session-checkpoint-extract"]) {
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
					if (req.method === "HEAD") return new Response(null);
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
				await server.stop();
			}
		});
	}
}

test("same-host path denial retries once and reports undelivered bytes", async () => {
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	const path = join(home, "transcript.txt");
	await writeFile(path, "User: denied twice\n");
	let posts = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			if (req.method === "HEAD") return new Response(null);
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
			transport.request("POST", "/api/hooks/session-checkpoint-extract", {
				body: { agentId: "agent-a", sessionKey: "twice", harness: "codex", transcriptPath: path },
			}),
		).rejects.toMatchObject({ status: 403 });
		expect(posts).toBe(2);
		expect(warn).toHaveBeenCalledWith(
			"Signet hook transcript delivery failed",
			expect.objectContaining({
				route: "/api/hooks/session-checkpoint-extract",
				agentId: "agent-a",
				sessionKey: "twice",
				byteSize: Buffer.byteLength("User: denied twice\n"),
			}),
		);
		warn.mockClear();
		await transport.outbox.enqueue({
			method: "POST",
			path: "/api/hooks/session-checkpoint-extract",
			body: { agentId: "agent-a", sessionKey: "twice", harness: "codex", transcriptPath: path },
		});
		await transport.flush();
		expect(warn).toHaveBeenCalledWith(
			"Signet hook transcript delivery failed",
			expect.objectContaining({
				route: "/api/hooks/session-checkpoint-extract",
				agentId: "agent-a",
				sessionKey: "twice",
				byteSize: Buffer.byteLength("User: denied twice\n"),
			}),
		);
	} finally {
		await server.stop();
		warn.mockRestore();
	}
});
