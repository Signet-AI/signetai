import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { buildKimiHookEntries } from "../../../integrations/kimi/connector/src/index";
import { repo } from "../../integration/org-mode/daemon";

export interface HostSetup {
	readonly origin: string;
	readonly root: string;
	readonly env: NodeJS.ProcessEnv;
	readonly sessionKey: string;
	readonly ready: () => Promise<void>;
}

export interface Host {
	readonly agentId: string;
	prompt(text: string): Promise<string>;
	reply(text: string): Promise<void>;
	compact(summary: string): Promise<unknown>;
	exit(): Promise<void>;
}

export type HostFactory = (setup: HostSetup) => Promise<Host>;

export const BEFORE_TOOL = "Let me look that up.";

type Handler = (event: unknown, ctx: unknown) => unknown;

function handlerMap(): {
	on(name: string, handler: Handler): void;
	fire: (name: string, event: object, ctx: object) => Promise<unknown>;
} {
	const handlers = new Map<string, Handler[]>();
	return {
		on: (name, handler) => {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		fire: async (name, event, ctx) => {
			let result: unknown;
			for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
			return result;
		},
	};
}

function field(value: unknown, ...path: readonly string[]): unknown {
	return path.reduce<unknown>(
		(current, key) => (typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined),
		value,
	);
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

const cli = join(repo, "surfaces/cli/src/cli.ts");

type HookInvocation = readonly string[] | { readonly installed: string };

interface CliEvents {
	readonly start?: HookInvocation;
	readonly prompt: HookInvocation;
	readonly promptPayload?: (prompt: string) => object;
	readonly reply?: HookInvocation;
	readonly compact?: HookInvocation;
	readonly exit?: { readonly args: HookInvocation; readonly payload: object };
	readonly transcript: boolean;
}

function cliHost(harness: string, events: CliEvents): HostFactory {
	return async ({ env, origin, root, sessionKey }) => {
		const file = join(root, `${sessionKey}.jsonl`);
		const common = { session_id: sessionKey, cwd: root, ...(events.transcript ? { transcript_path: file } : {}) };
		const hook = async (invocation: HookInvocation, payload: object): Promise<string> => {
			const command =
				"installed" in invocation
					? ["sh", "-c", invocation.installed]
					: [process.execPath, cli, "hook", ...invocation, "-H", harness];
			const child = Bun.spawn(command, {
				cwd: root,
				env: { ...env, SIGNET_DAEMON_URL: origin },
				stdin: new Blob([JSON.stringify({ ...common, ...payload })]),
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}: ${stderr}${stdout}`);
			return stdout.trim();
		};
		const append = async (role: "user" | "assistant", content: string): Promise<void> => {
			if (events.transcript)
				await appendFile(
					file,
					`${JSON.stringify({ type: role, sessionId: sessionKey, cwd: root, message: { role, content } })}\n`,
				);
		};
		if (events.start) {
			const output = await hook(events.start, { hook_event_name: "SessionStart", source: "startup" });
			if (!text(field(JSON.parse(output), "hookSpecificOutput", "additionalContext")))
				throw new Error(`${harness} ignores session-start output without additionalContext: ${output}`);
		}
		return {
			agentId: "default",
			prompt: async (prompt) => {
				const context = await hook(events.prompt, {
					hook_event_name: "UserPromptSubmit",
					...(events.promptPayload?.(prompt) ?? { prompt }),
				});
				await append("user", prompt);
				if ("installed" in events.prompt || !events.prompt.includes("--codex-json")) return context;
				return text(field(JSON.parse(context), "hookSpecificOutput", "additionalContext"));
			},
			reply: async (reply) => {
				await append("assistant", BEFORE_TOOL);
				await append("assistant", reply);
				if (events.reply)
					await hook(events.reply, {
						hook_event_name: "Stop",
						stop_hook_active: false,
						last_assistant_message: reply,
					});
			},
			compact: async () =>
				events.compact
					? (await hook(events.compact, {
							hook_event_name: "PreCompact",
							trigger: "auto",
							custom_instructions: null,
						})) || undefined
					: undefined,
			exit: async () => {
				if (events.exit) await hook(events.exit.args, events.exit.payload);
			},
		};
	};
}

const opencode: HostFactory = async ({ root, sessionKey }) => {
	const { SignetPlugin } = await import("../../../integrations/opencode/plugin/src/index");
	interface Message {
		readonly info: Record<string, unknown> & { readonly id: string; readonly role: string };
		readonly parts: { readonly type: string; text: string; readonly synthetic?: boolean }[];
	}
	let messages: Message[] | undefined = [];
	const add = (role: string, content: string, info: object = {}): Message => {
		const message = {
			info: { id: `msg_${messages?.length}`, sessionID: sessionKey, role, ...info },
			parts: [{ type: "text", text: content }],
		};
		messages?.push(message);
		return message;
	};
	const client = { session: { messages: async () => ({ data: structuredClone(messages) }) } };
	const hooks = await Reflect.apply(SignetPlugin, undefined, [{ directory: root, client }]);
	const fire = async (name: string, ...args: readonly unknown[]): Promise<void> => {
		const hook = Reflect.get(hooks, name);
		if (typeof hook === "function") await hook(...args);
	};
	const event = (type: string, properties: object): Promise<void> => fire("event", { event: { type, properties } });
	await event("session.created", { info: { id: sessionKey } });
	return {
		agentId: "default",
		prompt: async (prompt) => {
			const message = add("user", prompt);
			await fire(
				"chat.message",
				{ sessionID: sessionKey, messageID: message.info.id },
				{ message: message.info, parts: message.parts },
			);
			await fire("experimental.chat.system.transform", { sessionID: sessionKey }, { system: [] });
			const sent = { messages: structuredClone(messages ?? []) };
			await fire("experimental.chat.messages.transform", {}, sent);
			return sent.messages.at(-1)?.parts[0]?.text ?? "";
		},
		reply: async (reply) => {
			add("assistant", BEFORE_TOOL, { finish: "tool-calls" });
			add("assistant", reply, { finish: "stop" });
			await event("session.idle", { sessionID: sessionKey });
			await event("session.idle", { sessionID: sessionKey });
		},
		compact: async (summary) => {
			const output = { context: [], prompt: undefined };
			await fire("experimental.session.compacting", { sessionID: sessionKey }, output);
			add("assistant", summary, { summary: true, mode: "compaction" });
			add("user", "Continue if you have next steps.");
			await event("session.compacted", { sessionID: sessionKey });
			return output.context.length > 0 || output.prompt !== undefined ? output : undefined;
		},
		exit: async () => {
			messages = undefined;
			await event("session.deleted", { info: { id: sessionKey, directory: root } });
		},
	};
};

const openclaw: HostFactory = async ({ origin, root, sessionKey, ready }) => {
	const plugin = await import("../../../integrations/openclaw/memory-adapter/src/index");
	plugin._resetRegistration();
	const handlers = handlerMap();
	const quiet = (): void => undefined;
	Reflect.apply(plugin.default.register, plugin.default, [
		{
			pluginConfig: { enabled: true, daemonUrl: origin },
			registrationMode: "full",
			logger: { info: quiet, warn: quiet, error: quiet },
			registerTool: quiet,
			registerMemoryCapability: quiet,
			registerCli: quiet,
			registerService: quiet,
			on: handlers.on,
		},
	]);
	await ready();
	const sessionFile = join(root, `${sessionKey}.jsonl`);
	const sessionId = crypto.randomUUID();
	const ctx = { agentId: "main", sessionKey, sessionId, workspaceDir: root };
	const messages: object[] = [];
	return {
		agentId: "main",
		prompt: async (prompt) => {
			messages.push({ role: "user", content: prompt });
			const result = await handlers.fire("before_prompt_build", { prompt, messages: [...messages] }, ctx);
			return text(field(result, "prependContext"));
		},
		reply: async (reply) => {
			for (const text of [BEFORE_TOOL, reply]) messages.push({ role: "assistant", content: [{ type: "text", text }] });
			await handlers.fire("agent_end", { messages: [...messages], success: true, durationMs: 5 }, ctx);
		},
		compact: async (summary) => {
			const event = { messageCount: messages.length, sessionFile };
			const result = await handlers.fire("before_compaction", { ...event, messages: [...messages] }, ctx);
			writeFileSync(sessionFile, `${JSON.stringify({ type: "compaction", summary, firstKeptEntryId: "x" })}\n`);
			await handlers.fire("after_compaction", { ...event, compactedCount: 2 }, ctx);
			return result;
		},
		exit: async () => {
			await handlers.fire("session_end", { sessionId, sessionKey, messageCount: messages.length, reason: "new" }, ctx);
		},
	};
};

function piHost(load: () => Promise<{ readonly default: unknown }>, compacting: string): HostFactory {
	return async ({ root, sessionKey }) => {
		const extension = (await load()).default;
		if (typeof extension !== "function") throw new Error("Extension has no factory");
		const handlers = handlerMap();
		const quiet = (): void => undefined;
		const ui = { notify: quiet, setStatus: quiet, theme: { fg: (_color: string, value: string) => value } };
		extension({ on: handlers.on, ui, registerCommand: quiet, registerTool: quiet, sendMessage: quiet });
		const entries: object[] = [];
		const add = (role: string, content: unknown): number =>
			entries.push({ type: "message", id: String(entries.length), message: { role, content } });
		const ctx = {
			cwd: root,
			ui,
			sessionManager: {
				getBranch: () => entries,
				getEntries: () => entries,
				getHeader: () => ({ type: "session", id: sessionKey, cwd: root }),
				getSessionFile: () => undefined,
				getSessionId: () => sessionKey,
				buildSessionContext: () => ({ messages: [] }),
			},
		};
		await handlers.fire("session_start", { type: "session_start" }, ctx);
		return {
			agentId: "default",
			prompt: async (prompt) => {
				await handlers.fire("input", { type: "input", text: prompt, source: "interactive" }, ctx);
				const event = { type: "before_agent_start", prompt, systemPrompt: "" };
				const result = await handlers.fire("before_agent_start", event, ctx);
				add("user", [{ type: "text", text: prompt }]);
				return text(field(result, "message", "content"));
			},
			reply: async (reply) => {
				const messages = [BEFORE_TOOL, reply].map((text) => ({ role: "assistant", content: [{ type: "text", text }] }));
				for (const { role, content } of messages) add(role, content);
				await handlers.fire("agent_end", { type: "agent_end", messages }, ctx);
			},
			compact: async (summary) => {
				const preparation = {
					messagesToSummarize: [],
					turnPrefixMessages: [],
					tokensBefore: 10,
					firstKeptEntryId: "0",
				};
				const event = { type: compacting, sessionId: sessionKey, messages: [], preparation, branchEntries: entries };
				const result = await handlers.fire(compacting, event, ctx);
				const compactionEntry = { type: "compaction", summary, firstKeptEntryId: "0", tokensBefore: 10 };
				entries.push(compactionEntry);
				await handlers.fire("session_compact", { type: "session_compact", compactionEntry, fromExtension: false }, ctx);
				return result;
			},
			exit: async () => {
				await handlers.fire("session_shutdown", { type: "session_shutdown" }, ctx);
			},
		};
	};
}

const hermes: HostFactory = async ({ env, origin, root, sessionKey }) => {
	const site = join(root, "hermes-site");
	mkdirSync(join(site, "agent"), { recursive: true });
	cpSync(join(repo, "integrations/hermes-agent/connector/hermes-plugin"), join(site, "plugins/memory/signet"), {
		recursive: true,
	});
	for (const file of ["agent/__init__.py", "plugins/__init__.py", "plugins/memory/__init__.py"])
		writeFileSync(join(site, file), "");
	writeFileSync(join(site, "agent/memory_provider.py"), "class MemoryProvider:\n    pass\n");
	const child = Bun.spawn(
		["python3", join(repo, "tests/support/hook-contract/hermes_host.py"), sessionKey, join(root, "hermes-home"), root],
		{ cwd: root, env: { ...env, SIGNET_DAEMON_URL: origin, PYTHONPATH: site }, stdin: "pipe", stdout: "pipe" },
	);
	const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
	let buffered = "";
	const step = async (command: object): Promise<unknown> => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		await child.stdin.flush();
		while (!buffered.includes("\n")) {
			const { done, value } = await lines.read();
			if (done) throw new Error("Hermes host exited");
			buffered += value;
		}
		const [line = "", ...rest] = buffered.split("\n");
		buffered = rest.join("\n");
		return field(JSON.parse(line), "result");
	};
	return {
		agentId: "default",
		prompt: async (prompt) => text(await step({ step: "prompt", text: prompt })),
		reply: async (reply) => {
			await step({ step: "reply", text: reply, before: BEFORE_TOOL });
		},
		compact: async (summary) => (await step({ step: "compact", text: summary })) || undefined,
		exit: async () => {
			await step({ step: "exit" });
			child.stdin.end();
			await child.exited;
		},
	};
};

function kimiHook(event: string): HookInvocation {
	const entry = buildKimiHookEntries([process.execPath, cli]).find((entry) => entry.event === event);
	if (!entry) throw new Error(`The Kimi connector installs no ${event} hook`);
	return { installed: entry.command };
}

const turnStop = { prompt: ["user-prompt-submit", "--codex-json"], reply: ["session-end"], transcript: true };

export const hosts: Readonly<Record<string, HostFactory>> = {
	"claude-code": cliHost("claude-code", {
		prompt: ["user-prompt-submit"],
		reply: ["stop"],
		compact: ["pre-compaction"],
		exit: { args: ["session-end"], payload: { hook_event_name: "SessionEnd", reason: "prompt_input_exit" } },
		transcript: true,
	}),
	codex: cliHost("codex", turnStop),
	"muse-code": cliHost("muse-code", { ...turnStop, transcript: false }),
	kimi: cliHost("kimi", {
		start: kimiHook("SessionStart"),
		prompt: kimiHook("UserPromptSubmit"),
		promptPayload: (prompt) => ({
			prompt: [{ type: "text", text: prompt }],
			session_title: "New session",
			agent_id: "main",
			is_steer: false,
		}),
		exit: { args: kimiHook("SessionEnd"), payload: { hook_event_name: "SessionEnd", reason: "exit" } },
		transcript: false,
	}),
	opencode,
	openclaw,
	pi: piHost(() => import("../../../integrations/pi/extension/src/index"), "session_before_compact"),
	"oh-my-pi": piHost(() => import("../../../integrations/oh-my-pi/extension/src/index"), "session.compacting"),
	"hermes-agent": hermes,
};
