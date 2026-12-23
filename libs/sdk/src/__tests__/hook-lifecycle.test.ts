import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeHookBoundary } from "../hook-lifecycle.js";
import { NodeTransport, resolveTarget } from "../node.js";

describe("connector-supplied hook lifecycle", () => {
	test("applies only supplied boundaries and rejects unknown or inherited events", () => {
		const mapping = { sessionEndEvent: null, events: { reply: "turn", close: "final", invalid: "stop" } };
		expect(nativeHookBoundary(mapping, "reply")).toBe("turn");
		expect(nativeHookBoundary(mapping, "close")).toBe("final");
		for (const event of ["missing", "invalid", "toString", "constructor", "__proto__"]) {
			expect(nativeHookBoundary(mapping, event)).toBeUndefined();
		}
		expect(nativeHookBoundary(undefined, "close")).toBeUndefined();
	});
});

const hookLifecycle = {
	sessionEndEvent: "SessionEnd",
	events: { Stop: "turn", SessionEnd: "final", session_switch: "final" },
};

describe.each(["local", "remote"])("native boundaries on a %s target", (target) => {
	test.each([
		{ event: "SessionEnd", reason: "prompt_input_exit", delivered: "session_shutdown" },
		{ event: "SessionEnd", reason: undefined, delivered: "session_shutdown" },
		{ event: "SessionEnd", reason: "clear", delivered: "clear" },
		{ event: "Stop", reason: undefined, delivered: undefined },
		{ event: undefined, reason: "session_switch", delivered: "session_switch" },
		{ event: undefined, reason: "someone_elses_reason", delivered: "someone_elses_reason" },
	])("$event with reason $reason is delivered as $delivered", async ({ event, reason, delivered }) => {
		const home = await mkdtemp(join(tmpdir(), "native-exit-"));
		const bodies: Record<string, unknown>[] = [];
		const paths: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (request.method !== "POST") return new Response();
				paths.push(new URL(request.url).pathname);
				bodies.push(await request.json());
				return Response.json({ memoriesSaved: 0 });
			},
		});
		try {
			const transport = new NodeTransport(
				await resolveTarget({
					flagUrl: server.url.origin,
					...(target === "remote" ? { flagKey: "fixture-key" } : {}),
					env: { HOME: home },
					keyring: { get: async () => ({ state: "unavailable" }), set: async () => ({ state: "unavailable" }) },
				}),
				{ env: { HOME: home }, hookLifecycle },
			);
			await transport.request("POST", "/api/hooks/session-end", {
				body: { harness: "host", sessionKey: "s", ...(reason ? { reason } : {}) },
				nativeHookEvent: event,
			});
			const turn = event === "Stop";
			const ends = turn && target === "remote" ? [] : ["/api/hooks/session-end"];
			expect(paths).toEqual(ends);
			expect(bodies[0]?.reason).toBe(delivered);

			bodies.length = 0;
			paths.length = 0;
			await transport.request("POST", "/api/hooks/session-end", {
				body: { harness: "host", sessionKey: "s", agentId: "alice", lastAssistantMessage: "Done.", reason },
				nativeHookEvent: event,
			});
			expect(paths).toEqual([...(turn ? ["/api/hooks/stop"] : []), ...ends]);
			expect(bodies[0]).toMatchObject({ agentId: "alice", sessionKey: "s", lastAssistantMessage: "Done." });
			if (turn && ends.length > 0) expect(bodies[1]).not.toHaveProperty("lastAssistantMessage");
		} finally {
			await server.stop(true);
			await rm(home, { recursive: true, force: true });
		}
	});
});
