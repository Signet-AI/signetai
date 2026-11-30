import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeTransport, resolveTarget } from "../node";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "hook-wire-"));
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

test.each(["transcript_base_mismatch", "session_closed", "transcript_rewrite_on_closed_session"])(
	"%s preserves the primary error when consumed-upload cleanup conflicts",
	async (reason) => {
		const calls: string[] = [];
		let declarations = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const path = new URL(req.url).pathname;
				calls.push(`${req.method} ${path}`);
				if (req.method === "HEAD") return new Response(null);
				if (path === "/api/hooks/session-end/uploads") {
					declarations++;
					return Response.json({
						uploadId:
							declarations === 1 ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222",
						receivedBytes: 0,
						chunkBytes: 65536,
					});
				}
				if (req.method === "PATCH") return Response.json({ receivedBytes: (await req.arrayBuffer()).byteLength });
				if (req.method === "DELETE") return Response.json({ reason: "upload_consumed" }, { status: 409 });
				if (declarations === 1)
					return Response.json(reason === "transcript_base_mismatch" ? { reason } : { reason, retryable: false }, {
						status: 409,
					});
				return Response.json({ queued: true });
			},
		});
		try {
			const target = await resolveTarget({ flagUrl: server.url.origin, flagKey: "fixture-key", env: { HOME: home } });
			const transport = new NodeTransport(target, { env: { HOME: home } });
			const result = transport.request("POST", "/api/hooks/session-end", {
				body: { harness: "codex", agentId: "agent-a", sessionKey: "session-a", transcript: "User: recovery\n" },
			});
			if (reason !== "transcript_base_mismatch") {
				await expect(result).rejects.toMatchObject({ status: 409, body: { reason } });
				expect(declarations).toBe(1);
				expect((await transport.outbox.status()).pending).toBe(0);
			} else await result;
			expect(calls.filter((call) => call.startsWith("DELETE"))).toEqual([
				"DELETE /api/hooks/session-end/uploads/11111111-1111-4111-8111-111111111111",
			]);
			if (reason === "transcript_base_mismatch")
				expect(
					calls.indexOf("DELETE /api/hooks/session-end/uploads/11111111-1111-4111-8111-111111111111"),
				).toBeLessThan(calls.lastIndexOf("POST /api/hooks/session-end/uploads"));
		} finally {
			server.stop(true);
		}
	},
);

for (const source of ["path", "inline"] as const) {
	test(`remote session-end stages even small ${source} transcripts through A21`, async () => {
		const transcript = "User: A21 preserves the orange fox.\nAssistant: agreed.\n";
		const file = join(home, "capture.txt");
		await writeFile(file, transcript);
		const uploadId = "11111111-1111-4111-8111-111111111111";
		let received = "";
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				if (req.method === "HEAD" && new URL(req.url).pathname === "/") return new Response(null);
				const path = new URL(req.url).pathname;
				if (path === "/api/hooks/session-end/uploads")
					return Response.json({ uploadId, receivedBytes: 0, chunkBytes: 65536 });
				if (path.endsWith(uploadId)) {
					received += await req.text();
					return Response.json({ receivedBytes: Buffer.byteLength(received) });
				}
				return Response.json(await req.json());
			},
		});
		try {
			const target = await resolveTarget({ flagUrl: server.url.origin, flagKey: "fixture-key", env: { HOME: home } });
			const result = await new NodeTransport(target, { env: { HOME: home }, retries: 0 }).request<
				Record<string, unknown>
			>("POST", "/api/hooks/session-end", {
				body: {
					harness: "codex",
					agentId: "agent-a",
					sessionKey: "session-a",
					reason: "session_shutdown",
					...(source === "path" ? { transcriptPath: file } : { transcript }),
				},
			});
			expect(result.transcriptUpload).toEqual({ uploadId });
			expect(result.transcriptPath).toBeUndefined();
			expect(result.transcript).toBeUndefined();
			expect(received).toBe(transcript);
		} finally {
			server.stop(true);
		}
	});
}
