import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, test } from "bun:test";
import { SignetPlugin } from "./index.js";

const originalFetch = globalThis.fetch;
const originalDaemonUrl = process.env.SIGNET_DAEMON_URL;
const originalAgentId = process.env.SIGNET_AGENT_ID;
const originalEnabled = process.env.SIGNET_ENABLED;
const originalNoHooks = process.env.SIGNET_NO_HOOKS;

interface RequestRecord {
	readonly path: string;
	readonly body: Record<string, unknown>;
}

interface OpenCodeHooks {
	readonly event: (input: {
		readonly event: { readonly type: string; readonly properties?: Record<string, unknown> };
	}) => Promise<void>;
	readonly "tool.execute.before": (input: { readonly sessionID: string }) => Promise<void>;
	readonly "chat.message": (
		input: { readonly sessionID: string; readonly messageID?: string },
		output: { readonly parts: ReadonlyArray<{ readonly type: "text"; readonly text: string }> },
	) => Promise<void>;
	readonly "experimental.chat.messages.transform": (
		input: Record<string, never>,
		output: {
			messages: Array<{
				info: { id: string; sessionID: string; role: "user" | "assistant" };
				parts: Array<{ type: "text"; text: string }>;
			}>;
		},
	) => Promise<void>;
	readonly "experimental.chat.system.transform": (
		input: { readonly sessionID: string },
		output: { readonly system: string[] },
	) => Promise<void>;
	readonly "experimental.text.complete": (
		input: { readonly sessionID: string; readonly messageID: string; readonly partID: string },
		output: { text: string },
	) => Promise<void>;
	readonly "experimental.session.compacting": (
		input: { readonly sessionID: string },
		output: { readonly context: string[] },
	) => Promise<void>;
}

function installFetch(failures: Record<string, number> = {}): RequestRecord[] {
	const records: RequestRecord[] = [];
	globalThis.fetch = Object.assign(
		async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = new URL(String(input));
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			records.push({ path: url.pathname, body });
			const failing = failures[url.pathname] ?? 0;
			if (failing > 0) {
				failures[url.pathname] = failing - 1;
				return Response.json({ error: "rejected" }, { status: 400 });
			}

			if (url.pathname === "/api/hooks/session-start") {
				const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey : "";
				return Response.json({
					stableSystemPrompt: sessionKey ? `session-start:${sessionKey}` : "workspace-start",
					dynamicContext: sessionKey ? `session-start-dynamic:${sessionKey}` : "workspace-dynamic",
				});
			}

			if (url.pathname === "/api/hooks/user-prompt-submit") {
				return Response.json({
					dynamicContext: "prompt-submit-context",
					clockContext: "Current date/time: 2026-08-16T14:35:00-06:00 (America/Denver)",
				});
			}

			return Response.json({});
		},
		{ preconnect: originalFetch.preconnect },
	);
	return records;
}

async function createHooks(
	messages: readonly unknown[] = [],
	daemonUrl = "http://daemon.test",
): Promise<OpenCodeHooks> {
	process.env.SIGNET_DAEMON_URL = daemonUrl;
	const plugin = await SignetPlugin({
		directory: "/repo",
		client: {
			session: {
				messages: async () => ({ data: structuredClone(messages) }),
			},
		} as never,
	} as never);
	return plugin as OpenCodeHooks;
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalDaemonUrl === undefined) {
		delete process.env.SIGNET_DAEMON_URL;
	} else {
		process.env.SIGNET_DAEMON_URL = originalDaemonUrl;
	}
	if (originalAgentId === undefined) {
		delete process.env.SIGNET_AGENT_ID;
	} else {
		process.env.SIGNET_AGENT_ID = originalAgentId;
	}
	if (originalEnabled === undefined) {
		delete process.env.SIGNET_ENABLED;
	} else {
		process.env.SIGNET_ENABLED = originalEnabled;
	}
	if (originalNoHooks === undefined) {
		delete process.env.SIGNET_NO_HOOKS;
	} else {
		process.env.SIGNET_NO_HOOKS = originalNoHooks;
	}
});

describe("SignetPlugin OpenCode lifecycle", () => {
	test.each([
		["SIGNET_ENABLED=false", "SIGNET_ENABLED", "false"],
		["SIGNET_NO_HOOKS=1", "SIGNET_NO_HOOKS", "1"],
	] as const)("does not register hooks or contact the daemon when %s", async (_label, name, value) => {
		process.env.SIGNET_ENABLED = "true";
		delete process.env.SIGNET_NO_HOOKS;
		process.env[name] = value;
		const records = installFetch();

		const plugin = await SignetPlugin({ directory: "/repo" } as never);

		expect(plugin).toEqual({});
		expect(records).toEqual([]);
	});

	test("injects per-session start context when system transform runs before chat.message", async () => {
		delete process.env.SIGNET_AGENT_ID;
		const records = installFetch();
		const hooks = await createHooks();
		await hooks.event({
			event: { type: "session.created", properties: { id: "child-transform-first", parentID: "parent" } },
		});

		const output = { system: [] };
		await hooks["experimental.chat.system.transform"]({ sessionID: "child-transform-first" }, output);

		expect(output.system.join("\n")).toContain("session-start:child-transform-first");
		expect(records).toContainEqual({
			path: "/api/hooks/session-start",
			body: {
				harness: "opencode",
				project: "/repo",
				sessionKey: "child-transform-first",
				parentSessionKey: "parent",
				runtimePath: "plugin",
			},
		});
	});

	test("retains initial dynamic context when system transform precedes chat.message", async () => {
		installFetch();
		const hooks = await createHooks();
		await hooks["experimental.chat.system.transform"]({ sessionID: "dynamic-before-chat" }, { system: [] });
		await hooks["chat.message"](
			{ sessionID: "dynamic-before-chat" },
			{ parts: [{ type: "text", text: "continue the task" }] },
		);

		const apiOutput = {
			messages: [
				{
					info: { id: "dynamic-message", sessionID: "dynamic-before-chat", role: "user" as const },
					parts: [{ type: "text" as const, text: "continue the task" }],
				},
			],
		};
		await hooks["experimental.chat.messages.transform"]({}, apiOutput);
		expect(apiOutput.messages[0]?.parts[0]?.text).toContain("session-start-dynamic:dynamic-before-chat");
	});

	test("keeps turn context available for title and primary transforms", async () => {
		delete process.env.SIGNET_AGENT_ID;
		installFetch();
		const hooks = await createHooks();
		await hooks.event({
			event: { type: "session.created", properties: { id: "child-chat-first", parentID: "parent" } },
		});

		await hooks["chat.message"](
			{ sessionID: "child-chat-first" },
			{ parts: [{ type: "text", text: "start the delegated task" }] },
		);
		const titleOutput = { system: ["provider system prefix"] };
		const primaryOutput = { system: ["provider system prefix"] };
		await hooks["experimental.chat.system.transform"]({ sessionID: "child-chat-first" }, titleOutput);
		await hooks["experimental.chat.system.transform"]({ sessionID: "child-chat-first" }, primaryOutput);

		for (const output of [titleOutput, primaryOutput]) {
			expect(output.system.join("\n")).toContain("session-start:child-chat-first");
			expect(output.system.join("\n")).not.toContain("prompt-submit-context");
		}
		expect(titleOutput.system).toEqual(primaryOutput.system);

		const apiOutput = {
			messages: [
				{
					info: { id: "prompt-1", sessionID: "child-chat-first", role: "user" as const },
					parts: [{ type: "text" as const, text: "start the delegated task" }],
				},
			],
		};
		await hooks["experimental.chat.messages.transform"]({}, apiOutput);
		expect(apiOutput.messages[0]?.parts[0]?.text).toContain("prompt-submit-context");
		expect(apiOutput.messages[0]?.parts[0]?.text).toContain('<signet-memory source="api-context">');
		expect(apiOutput.messages[0]?.parts[0]?.text).toContain(
			"Current date/time: 2026-08-16T14:35:00-06:00 (America/Denver)",
		);
		expect(apiOutput.messages[0]?.parts[0]?.text).not.toContain(
			'<signet-memory source="api-context">Current date/time:',
		);
		const replayedContent = apiOutput.messages[0]?.parts[0]?.text;
		await hooks["experimental.chat.messages.transform"]({}, apiOutput);
		expect(apiOutput.messages[0]?.parts[0]?.text).toBe(replayedContent);
		expect(replayedContent?.match(/Current date\/time:/g)).toHaveLength(1);
	});

	test("keeps provider-bound memory context idempotent on the real messageID path", async () => {
		delete process.env.SIGNET_AGENT_ID;
		installFetch();
		const hooks = await createHooks();
		const sessionID = "memory-context-replay";
		const messageID = "memory-context-message";
		const userText = "continue with the memory-backed task";

		await hooks["chat.message"]({ sessionID, messageID }, { parts: [{ type: "text", text: userText }] });
		const apiOutput = {
			messages: [
				{
					info: { id: messageID, sessionID, role: "user" as const },
					parts: [{ type: "text" as const, text: userText }],
				},
			],
		};

		await hooks["experimental.chat.messages.transform"]({}, apiOutput);
		const firstProviderText = apiOutput.messages[0]?.parts[0]?.text;
		expect(firstProviderText?.match(/Current date\/time:/g)).toHaveLength(1);
		const memoryIndex = firstProviderText?.indexOf('<signet-memory source="api-context">') ?? -1;
		const clockIndex = firstProviderText?.indexOf("<signet-clock-context>") ?? -1;
		expect(memoryIndex).toBeGreaterThanOrEqual(0);
		expect(clockIndex).toBeGreaterThan(memoryIndex);

		for (let iteration = 0; iteration < 3; iteration += 1) {
			await hooks["experimental.chat.messages.transform"]({}, apiOutput);
			expect(apiOutput.messages[0]?.parts[0]?.text).toBe(firstProviderText);
			expect(apiOutput.messages[0]?.parts[0]?.text.match(/Current date\/time:/g)).toHaveLength(1);
		}
	});

	test("scrubs a memory fence before completed assistant text is exposed", async () => {
		installFetch();
		const hooks = await createHooks();
		const output = { text: "visible <signet-memory-context>private context</signet-memory-context> text" };

		await hooks["experimental.text.complete"](
			{ sessionID: "scrub-session", messageID: "message", partID: "part" },
			output,
		);

		expect(output.text).toBe("visible  text");
	});

	test("clears prior turn context when the next message has no text", async () => {
		delete process.env.SIGNET_AGENT_ID;
		installFetch();
		const hooks = await createHooks();

		await hooks["chat.message"](
			{ sessionID: "non-text-next-turn" },
			{ parts: [{ type: "text", text: "recall this turn" }] },
		);
		await hooks["chat.message"]({ sessionID: "non-text-next-turn" }, { parts: [{ type: "text", text: "" }] });
		const output = { system: [] };
		await hooks["experimental.chat.system.transform"]({ sessionID: "non-text-next-turn" }, output);

		expect(output.system.join("\n")).not.toContain("session-start:non-text-next-turn");
		expect(output.system.join("\n")).not.toContain("prompt-submit-context");
	});

	test("does not let an older prompt response overwrite a newer turn", async () => {
		delete process.env.SIGNET_AGENT_ID;
		let releaseSessionStart: (() => void) | undefined;
		let markSessionStartStarted: (() => void) | undefined;
		let releaseOlderPrompt: (() => void) | undefined;
		let markOlderPromptStarted: (() => void) | undefined;
		const sessionStartGate = new Promise<void>((resolve) => {
			releaseSessionStart = resolve;
		});
		const sessionStartStarted = new Promise<void>((resolve) => {
			markSessionStartStarted = resolve;
		});
		const olderPromptGate = new Promise<void>((resolve) => {
			releaseOlderPrompt = resolve;
		});
		const olderPromptStarted = new Promise<void>((resolve) => {
			markOlderPromptStarted = resolve;
		});
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
				const url = new URL(String(input));
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				if (url.pathname === "/api/hooks/session-start") {
					if (body.sessionKey) {
						markSessionStartStarted?.();
						await sessionStartGate;
						return Response.json({ inject: "session-start-context" });
					}
					return Response.json({ inject: "workspace-start" });
				}
				if (url.pathname === "/api/hooks/user-prompt-submit") {
					if (body.userMessage === "older prompt") {
						markOlderPromptStarted?.();
						await olderPromptGate;
						return Response.json({ inject: "older-prompt-context" });
					}
					return Response.json({ inject: "newer-prompt-context" });
				}
				return Response.json({});
			},
			{ preconnect: originalFetch.preconnect },
		);
		const hooks = await createHooks();

		const olderChat = hooks["chat.message"](
			{ sessionID: "overlapping-turns" },
			{ parts: [{ type: "text", text: "older prompt" }] },
		);
		await sessionStartStarted;
		const newerChat = hooks["chat.message"](
			{ sessionID: "overlapping-turns" },
			{ parts: [{ type: "text", text: "newer prompt" }] },
		);
		releaseSessionStart?.();
		await olderPromptStarted;
		await newerChat;
		releaseOlderPrompt?.();
		await olderChat;

		const output = { system: [] };
		await hooks["experimental.chat.system.transform"]({ sessionID: "overlapping-turns" }, output);
		expect(output.system.join("\n")).toContain("session-start-context");
		expect(output.system.join("\n")).not.toContain("newer-prompt-context");
		const apiOutput = {
			messages: [
				{
					info: { id: "newer-prompt", sessionID: "overlapping-turns", role: "user" as const },
					parts: [{ type: "text" as const, text: "newer prompt" }],
				},
			],
		};
		await hooks["experimental.chat.messages.transform"]({}, apiOutput);
		expect(apiOutput.messages[0]?.parts[0]?.text).toContain("newer-prompt-context");
		expect(apiOutput.messages[0]?.parts[0]?.text).not.toContain("older-prompt-context");
	});

	test("does not restore turn context after session end", async () => {
		delete process.env.SIGNET_AGENT_ID;
		let releasePrompt: (() => void) | undefined;
		let markPromptStarted: (() => void) | undefined;
		const promptGate = new Promise<void>((resolve) => {
			releasePrompt = resolve;
		});
		const promptStarted = new Promise<void>((resolve) => {
			markPromptStarted = resolve;
		});
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL): Promise<Response> => {
				const url = new URL(String(input));
				if (url.pathname === "/api/hooks/session-start") return Response.json({ inject: "session-start-context" });
				if (url.pathname === "/api/hooks/user-prompt-submit") {
					markPromptStarted?.();
					await promptGate;
					return Response.json({ inject: "late-prompt-context" });
				}
				return Response.json({});
			},
			{ preconnect: originalFetch.preconnect },
		);
		const hooks = await createHooks();

		const chat = hooks["chat.message"](
			{ sessionID: "ending-turn" },
			{ parts: [{ type: "text", text: "ending prompt" }] },
		);
		await promptStarted;
		await hooks.event({ event: { type: "session.deleted", properties: { id: "ending-turn" } } });
		releasePrompt?.();
		await chat;

		const output = { system: [] };
		await hooks["experimental.chat.system.transform"]({ sessionID: "ending-turn" }, output);
		expect(output.system.join("\n")).not.toContain("late-prompt-context");
	});

	test("single-flights concurrent per-session start hooks", async () => {
		delete process.env.SIGNET_AGENT_ID;
		const records: RequestRecord[] = [];
		let releaseSessionStart: (() => void) | undefined;
		const sessionStartGate = new Promise<void>((resolve) => {
			releaseSessionStart = resolve;
		});
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
				const url = new URL(String(input));
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				records.push({ path: url.pathname, body });

				if (url.pathname === "/api/hooks/session-start") {
					const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey : "";
					if (sessionKey) await sessionStartGate;
					return Response.json({ inject: sessionKey ? `session-start:${sessionKey}` : "workspace-start" });
				}

				if (url.pathname === "/api/hooks/user-prompt-submit") {
					return Response.json({ inject: "prompt-submit-context" });
				}

				return Response.json({});
			},
			{ preconnect: originalFetch.preconnect },
		);
		const hooks = await createHooks();
		const output = { system: [] };

		const chat = hooks["chat.message"](
			{ sessionID: "concurrent-child" },
			{ parts: [{ type: "text", text: "start concurrent child" }] },
		);
		const transform = hooks["experimental.chat.system.transform"]({ sessionID: "concurrent-child" }, output);
		await Promise.resolve();
		releaseSessionStart?.();
		await Promise.all([chat, transform]);

		const sessionStarts = records.filter(
			(record) => record.path === "/api/hooks/session-start" && record.body.sessionKey === "concurrent-child",
		);
		expect(sessionStarts).toHaveLength(1);
		expect(output.system.join("\n").match(/session-start:concurrent-child/g)).toHaveLength(1);
	});

	test("does not fail closed when per-session start context is unavailable", async () => {
		delete process.env.SIGNET_AGENT_ID;
		let sessionStartCount = 0;
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL): Promise<Response> => {
				const url = new URL(String(input));
				if (url.pathname === "/api/hooks/session-start") {
					sessionStartCount += 1;
					if (sessionStartCount > 1) return new Response("daemon unavailable", { status: 503 });
					return Response.json({ inject: "workspace-start" });
				}
				return Response.json({});
			},
			{ preconnect: originalFetch.preconnect },
		);
		const hooks = await createHooks();
		const output = { system: [] };

		await expect(
			hooks["experimental.chat.system.transform"]({ sessionID: "daemon-down-child" }, output),
		).resolves.toBeUndefined();
	});

	test("does not skip prompt-submit when per-session start context is unavailable", async () => {
		delete process.env.SIGNET_AGENT_ID;
		const records: RequestRecord[] = [];
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
				const url = new URL(String(input));
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				records.push({ path: url.pathname, body });
				if (url.pathname === "/api/hooks/session-start") {
					return new Response("daemon unavailable", { status: 503 });
				}
				if (url.pathname === "/api/hooks/user-prompt-submit") {
					return Response.json({ inject: "prompt-submit-context" });
				}
				return Response.json({});
			},
			{ preconnect: originalFetch.preconnect },
		);
		const hooks = await createHooks();

		await hooks["chat.message"]({ sessionID: "daemon-down-child" }, { parts: [{ type: "text", text: "keep recall" }] });

		expect(records.map((record) => record.path)).toContain("/api/hooks/user-prompt-submit");
	});

	test("threads configured Signet agent scope through session-end", async () => {
		process.env.SIGNET_AGENT_ID = "named-agent";
		const records = installFetch();
		const hooks = await createHooks();

		await hooks.event({
			event: { type: "session.deleted", properties: { sessionID: "finished-session" } },
		});
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect(records).toContainEqual({
			path: "/api/hooks/session-end",
			body: {
				harness: "opencode",
				agentId: "named-agent",
				runtimePath: "plugin",
				reason: "session.deleted",
				boundary: "final",
				sessionKey: "finished-session",
				cwd: "/repo",
			},
		});
	});

	test("threads configured Signet agent scope through pre-compaction", async () => {
		process.env.SIGNET_AGENT_ID = "named-agent";
		const records = installFetch();
		const hooks = await createHooks();
		const output = { context: [] };

		await hooks["experimental.session.compacting"]({ sessionID: "compact-session" }, output);

		expect(records).toContainEqual({
			path: "/api/hooks/pre-compaction",
			body: {
				harness: "opencode",
				agentId: "named-agent",
				sessionKey: "compact-session",
				runtimePath: "plugin",
			},
		});
	});
	test("leaves a host compaction summary out of the transcript", async () => {
		const records = installFetch();
		const message = (id: string, role: string, text: string, summary: unknown) => ({
			info: { id, sessionID: "s", role, summary },
			parts: [{ type: "text" as const, text }],
		});
		const hooks = await createHooks(
			[
				message("m1", "user", "Question", { title: "A question", diffs: [] }),
				message("m2", "assistant", "Answer", false),
				message("m3", "assistant", "What we did", true),
			],
			"http://127.0.0.1:9",
		);
		await hooks.event({ event: { type: "session.compacted", properties: { sessionID: "s" } } });
		await hooks.event({ event: { type: "session.deleted", properties: { info: { id: "s" } } } });
		const body = (path: string) => records.find((record) => record.path === path)?.body;
		expect(body("/api/hooks/session-end")?.transcript).toBe("User: Question\nAssistant: Answer");
		expect(body("/api/hooks/compaction-complete")).toMatchObject({ summary: "What we did" });
	});

	test("records each whole reply until it is accepted, then once, and sends the compaction summary from the session's messages", async () => {
		const records = installFetch({ "/api/hooks/stop": 1 });
		const message = (id: string, role: "user" | "assistant", text: string, summary = false) => ({
			info: { id, sessionID: "s", role, summary },
			parts: [{ type: "text" as const, text }],
		});
		const messages = [message("m1", "user", "Question"), message("m2", "assistant", "Working on it")];
		const hooks = await createHooks(messages, "http://127.0.0.1:9");
		const fire = (type: string): Promise<void> => hooks.event({ event: { type, properties: { sessionID: "s" } } });
		const bodies = (path: string) => records.filter((record) => record.path === path).map((record) => record.body);

		messages.push(message("m3", "assistant", "Answer"));
		await fire("session.idle");
		await fire("session.idle");
		await fire("session.idle");
		messages.push(message("m4", "user", "Interrupted question"));
		await fire("session.idle");
		messages.push(message("m5", "assistant", "What we did", true));
		await fire("session.compacted");
		await fire("session.idle");

		messages.push(message("m6", "assistant", "One more thing"));
		await fire("session.idle");

		expect(bodies("/api/hooks/stop").map((body) => body.lastAssistantMessage)).toEqual([
			"Working on it\nAnswer",
			"Working on it\nAnswer",
			"One more thing",
		]);
		expect(bodies("/api/hooks/session-end")).toEqual([]);
		expect(bodies("/api/hooks/compaction-complete")).toEqual([
			expect.objectContaining({ sessionKey: "s", summary: "What we did", project: "/repo" }),
		]);
	});

	test("records a stopped turn once, in order, when its two idle events overlap and its message grows between them", async () => {
		const records = installFetch();
		const message = (id: string, role: "user" | "assistant", ...texts: readonly string[]) => ({
			info: { id, sessionID: "s", role },
			parts: texts.map((text) => ({ type: "text" as const, text })),
		});
		const messages = [message("m1", "user", "Question"), message("m2", "assistant", "Working", "")];
		const hooks = await createHooks(messages, "http://127.0.0.1:9");
		const idle = (): Promise<void> => hooks.event({ event: { type: "session.idle", properties: { sessionID: "s" } } });
		const replies = (): readonly unknown[] =>
			records.filter(({ path }) => path === "/api/hooks/stop").map(({ body }) => body.lastAssistantMessage);

		await Promise.all([idle(), idle()]);
		expect(replies()).toEqual(["Working"]);

		messages[1] = message("m2", "assistant", "Working", "Partial answer");
		await Promise.all([idle(), idle()]);
		expect(replies()).toEqual(["Working", "Partial answer"]);

		messages.push(message("m3", "user", "Again"), message("m4", "assistant", "Working"));
		await idle();
		expect(replies()).toEqual(["Working", "Partial answer", "Working"]);
	});

	test.each(["deleted", "refused"] as const)(
		"keeps text added while an earlier turn end is still posting: %s",
		async (outcome) => {
			const records = installFetch();
			const send = globalThis.fetch;
			let release: (() => void) | undefined;
			let gate: Promise<void> | undefined = new Promise((resolve) => {
				release = resolve;
			});
			globalThis.fetch = Object.assign(
				async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
					const response = await send(input, init);
					if (!gate || !String(input).includes("/api/hooks/stop")) return response;
					const held = gate;
					gate = undefined;
					await held;
					return Response.json({ recorded: true }, { status: outcome === "deleted" ? 200 : 400 });
				},
				{ preconnect: originalFetch.preconnect },
			);
			const message = (id: string, role: "user" | "assistant", ...texts: readonly string[]) => ({
				info: { id, sessionID: "s", role },
				parts: texts.map((text) => ({ type: "text" as const, text })),
			});
			const messages = [message("m1", "user", "Question"), message("m2", "assistant", "Working")];
			const hooks = await createHooks(messages, "http://127.0.0.1:9");
			const end = async (type: "session.idle" | "session.deleted"): Promise<Promise<void>[]> => {
				const ended = hooks.event({ event: { type, properties: { sessionID: "s" } } });
				await Bun.sleep(20);
				return [ended];
			};
			const replies = (): readonly unknown[] =>
				records.filter(({ path }) => path === "/api/hooks/stop").map(({ body }) => body.lastAssistantMessage);

			const ends = await end("session.idle");
			while (replies().length === 0) await Bun.sleep(5);
			messages[1] = message("m2", "assistant", "Working", "Tail");
			ends.push(...(await end("session.idle")));
			if (outcome === "deleted") messages.length = 0;
			if (outcome === "refused") messages.push(message("m3", "user", "Next"), message("m4", "assistant", "Answer"));
			ends.push(...(await end(outcome === "deleted" ? "session.deleted" : "session.idle")));
			release?.();
			await Promise.all(ends);

			const joined = replies().map((reply) => String(reply).replace(/\s+/g, " "));
			expect(joined).toEqual(outcome === "deleted" ? ["Working", "Tail"] : ["Working", "Working Tail", "Answer"]);
		},
	);

	test("refreshes peer notifications at tool and system-transform hooks", async () => {
		const records = installFetch();
		const hooks = await createHooks();
		const original = globalThis.fetch;
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
				const url = new URL(String(input));
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				records.push({ path: url.pathname, body });
				if (url.pathname === "/api/hooks/notifications") {
					return Response.json({ inject: "peer-notification" });
				}
				return original(input, init);
			},
			{ preconnect: original.preconnect },
		);

		await hooks["tool.execute.before"]({ sessionID: "notify-session" });
		const output = { system: [] as string[] };
		await hooks["experimental.chat.system.transform"]({ sessionID: "notify-session" }, output);

		expect(output.system.join("\n")).toContain("peer-notification");
		expect(
			records.some(
				(record) =>
					record.path === "/api/hooks/notifications" && record.body.hook === "experimental.chat.system.transform",
			),
		).toBe(true);
	});
});
