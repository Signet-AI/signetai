import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeTransport, resolveTarget } from "../node";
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
