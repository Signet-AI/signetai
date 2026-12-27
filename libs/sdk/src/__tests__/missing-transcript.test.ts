import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeTransport, resolveTarget } from "../node";

const UPLOADS = "/api/hooks/session-end/uploads";
const uploadId = "11111111-1111-4111-8111-111111111111";
const hookLifecycle = { sessionEndEvent: "SessionEnd", events: { Stop: "turn", SessionEnd: "final", other: "final" } };

interface Delivery {
	readonly path: string;
	readonly key: string | null;
	readonly body: Record<string, unknown>;
}

let home = "";
let server: ReturnType<typeof Bun.serve>;
let deliveries: Delivery[];
let notices: Record<string, unknown>[];
let offline: boolean;
let uploadExpired: boolean;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "missing-transcript-"));
	deliveries = [];
	notices = [];
	offline = false;
	uploadExpired = false;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === UPLOADS) return Response.json({ uploadId, receivedBytes: 0, chunkBytes: 65536 });
			if (request.method === "PATCH") return Response.json({ receivedBytes: (await request.arrayBuffer()).byteLength });
			if (path.startsWith(UPLOADS))
				return Response.json({ uploadId, receivedBytes: 0, chunkBytes: 65536 }, { status: uploadExpired ? 404 : 200 });
			if (request.method !== "POST") return new Response();
			if (offline) return Response.json({ error: "unavailable" }, { status: 503 });
			deliveries.push({ path, key: request.headers.get("idempotency-key"), body: await request.json() });
			return Response.json({ memoriesSaved: 0, queued: true });
		},
	});
});

afterEach(async () => {
	await server.stop(true);
	await rm(home, { recursive: true, force: true });
});

async function connect(remote = true): Promise<NodeTransport> {
	const target = await resolveTarget({
		flagUrl: server.url.origin,
		...(remote ? { flagKey: "fixture-key" } : {}),
		env: { HOME: home },
		keyring: { get: async () => ({ state: "unavailable" }), set: async () => ({ state: "unavailable" }) },
	});
	return new NodeTransport(target, {
		env: { HOME: home },
		retries: 0,
		hookLifecycle,
		onTranscriptFailure: (_message, details) => notices.push(details),
	});
}

function sessionEnd(path: string, extra: object = {}): object {
	return { harness: "claude-code", agentId: "alice", sessionKey: "gone", transcriptPath: path, ...extra };
}

describe("remote session-end whose transcript file is gone", () => {
	test.each([
		{ name: "native exit", event: "SessionEnd", extra: { reason: "other" }, reason: "session_shutdown" },
		{ name: "native clear", event: "SessionEnd", extra: { reason: "clear" }, reason: "clear" },
		{ name: "bare SDK call", event: undefined, extra: {}, reason: "session_shutdown" },
	])("is delivered once without evidence: $name", async ({ event, extra, reason }) => {
		const transport = await connect();
		await transport.request("POST", "/api/hooks/session-end", {
			body: sessionEnd(join(home, "never-written.jsonl"), extra),
			nativeHookEvent: event,
		});
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]?.body).toMatchObject({ harness: "claude-code", agentId: "alice", sessionKey: "gone" });
		expect(deliveries[0]?.body.reason).toBe(reason);
		for (const key of ["transcript", "transcriptPath", "transcriptUpload"])
			expect(deliveries[0]?.body).not.toHaveProperty(key);
		expect(await transport.outbox.status()).toMatchObject({ pending: 0, quarantined: 0 });
		expect(notices).toHaveLength(1);
	});

	test("a turn records its reply and never ends the session, first or on replay", async () => {
		const transport = await connect();
		const send = (event: string, path: string, extra: object = {}): Promise<unknown> =>
			transport.request("POST", "/api/hooks/session-end", { body: sessionEnd(path, extra), nativeHookEvent: event });
		const path = join(home, "session.jsonl");
		await send("Stop", path, { lastAssistantMessage: "First." });
		await writeFile(path, "User: hi\nAssistant: Second.");
		offline = true;
		await expect(send("Stop", path, { lastAssistantMessage: "Second." })).rejects.toThrow();
		await expect(send("Stop", path)).rejects.toThrow();
		await rm(path);
		offline = false;
		uploadExpired = true;
		await transport.flush({ force: true });
		expect(await send("Stop", path)).toEqual({ recorded: false });
		await send("SessionEnd", path);
		expect(deliveries.map(({ path: route, body }) => [route, body.lastAssistantMessage])).toEqual([
			["/api/hooks/stop", "First."],
			["/api/hooks/stop", "Second."],
			["/api/hooks/session-end", undefined],
		]);
		expect(deliveries[1]?.body).toEqual({
			harness: "claude-code",
			agentId: "alice",
			sessionKey: "gone",
			lastAssistantMessage: "Second.",
		});
		expect(await transport.outbox.status()).toMatchObject({ pending: 0, quarantined: 0 });
	});

	test("a local turn whose reply is too long for the stop hook uploads its transcript instead", async () => {
		const transport = await connect(false);
		for (const length of [262_144, 262_145])
			await transport.request("POST", "/api/hooks/session-end", {
				body: {
					harness: "claude-code",
					sessionKey: "s",
					transcript: "User: hi",
					lastAssistantMessage: "x".repeat(length),
				},
				nativeHookEvent: "Stop",
			});
		expect(deliveries.map(({ path, body }) => [path, body.transcriptUpload])).toEqual([
			["/api/hooks/stop", undefined],
			["/api/hooks/session-end", { uploadId }],
		]);
		await transport.request("POST", "/api/hooks/session-end", {
			body: {
				harness: "claude-code",
				sessionKey: "s",
				transcript: "User: hi",
				lastAssistantMessage: "x".repeat(262_145),
			},
			nativeHookEvent: "SessionEnd",
		});
		expect(deliveries[2]?.body.transcript).toBe("User: hi");
	});

	test("keeps inline evidence sent with the missing path", async () => {
		const transport = await connect();
		await transport.request("POST", "/api/hooks/session-end", {
			body: sessionEnd(join(home, "never-written.jsonl"), { transcript: "User: hi" }),
		});
		expect(deliveries[0]?.body.transcriptUpload).toEqual({ uploadId });
	});

	test.each([
		{ name: "upload received", expired: false, expected: { transcriptUpload: { uploadId } } },
		{ name: "upload expired", expired: true, expected: { reason: "session_shutdown" } },
	])("closes once on outbox replay and releases the entry behind it: $name", async ({ expired, expected }) => {
		const path = join(home, "session.jsonl");
		await writeFile(path, "User: hi\nAssistant: hello");
		const transport = await connect();
		offline = true;
		await expect(
			transport.request("POST", "/api/hooks/session-end", {
				body: sessionEnd(path),
				headers: { "idempotency-key": "close-once" },
			}),
		).rejects.toThrow();
		await expect(
			transport.request("POST", "/api/hooks/session-end", { body: { harness: "claude-code", sessionKey: "next" } }),
		).rejects.toThrow();
		await rm(path);
		offline = false;
		uploadExpired = expired;
		expect(await transport.flush({ force: true })).toMatchObject({ pending: 0 });
		expect(deliveries.map((delivery) => delivery.body.sessionKey)).toEqual(["gone", "next"]);
		expect(deliveries[0]).toMatchObject({ key: "close-once", body: expected });
	});

	test("still fails when the transcript exists but cannot be captured", async () => {
		const directory = join(home, "not-a-file");
		await mkdir(directory);
		const transport = await connect();
		await expect(
			transport.request("POST", "/api/hooks/session-end", { body: sessionEnd(directory) }),
		).rejects.toMatchObject({ code: "transcript_capture_failed" });
		expect(deliveries).toEqual([]);
	});

	test.each(["pre-compaction", "session-checkpoint-extract"])("does not block %s", async (hook) => {
		const transport = await connect();
		await transport.request("POST", `/api/hooks/${hook}`, { body: sessionEnd(join(home, "never-written.jsonl")) });
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]?.body).not.toHaveProperty("transcriptPath");
	});
});
