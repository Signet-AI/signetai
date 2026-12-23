import { readTurnContext, resolveTarget } from "@signet/sdk/node";
import type { Plugin, PluginInput } from "@opencode-ai/plugin";
import {
	STATIC_IDENTITY_SESSION_START_TIMEOUT_STATUS,
	composeApiUserContent,
	readStaticIdentity,
	resolvePromptSubmitTimeoutMs,
	resolveWorkspacePath,
	resolveSessionStartTimeoutMs,
	scrubPromptContext,
	stripInternalMemoryContext,
} from "@signet/core";
import { createDaemonClient } from "./daemon-client.js";
import { createTools } from "./tools.js";
import {
	DAEMON_URL_DEFAULT,
	FETCH_TIMEOUT_ENV,
	HARNESS,
	PROMPT_SUBMIT_TIMEOUT_ENV,
	READ_TIMEOUT,
	RUNTIME_PATH,
	SESSION_START_TIMEOUT_ENV,
	WRITE_TIMEOUT,
} from "./types.js";

interface SessionStartResult {
	readonly inject?: string;
	readonly recentContext?: string;
	readonly stableSystemPrompt?: string;
	readonly dynamicContext?: string;
	readonly contextHash?: string;
	readonly contextVersion?: number;
}

interface PreCompactionResult {
	readonly guidelines?: string;
	readonly summaryPrompt?: string;
}

interface HookNotificationResult {
	readonly inject?: string;
	readonly dynamicContext?: string;
	readonly notifications?: {
		readonly inject?: string;
		readonly dynamicContext?: string;
	};
}

interface UserPromptSubmitResult extends HookNotificationResult {
	readonly clockContext?: string;
	readonly memoryCount?: number;
	readonly contextHash?: string;
	readonly contextVersion?: number;
}

function readContextString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

const CLOCK_CONTEXT_START = "<signet-clock-context>";
const CLOCK_CONTEXT_END = "</signet-clock-context>";

function stripAppendedClockContext(text: string): string {
	const blockStart = `\n\n${CLOCK_CONTEXT_START}\n`;
	const blockEnd = `\n${CLOCK_CONTEXT_END}`;
	if (!text.endsWith(blockEnd)) return text;
	const start = text.lastIndexOf(blockStart);
	if (start < 0) return text;
	return text.slice(0, start).trimEnd();
}

function appendClockContext(text: string, clockContext: string): string {
	const cleanText = stripAppendedClockContext(text);
	const clockBlock = `${CLOCK_CONTEXT_START}\n${clockContext}\n${CLOCK_CONTEXT_END}`;
	return [cleanText, clockBlock].filter((part) => part.length > 0).join("\n\n");
}
const MAX_ACTIVE_TURNS = 64;
interface ActiveTurn {
	messageID?: string;
	userText: string;
	dynamicContext: string;
	clockContext: string;
	notificationInject: string;
}
const activeTurns = new Map<string, ActiveTurn>();

function beginTurn(sessionID: string, messageID: string | undefined, userText: string): ActiveTurn {
	if (activeTurns.size >= MAX_ACTIVE_TURNS) {
		const oldest = activeTurns.keys().next().value;
		if (oldest !== undefined) activeTurns.delete(oldest);
	}
	const turn = { messageID, userText, dynamicContext: "", clockContext: "", notificationInject: "" };
	activeTurns.set(sessionID, turn);
	return turn;
}

function appendTurnContext(sessionID: string, turn: ActiveTurn, context: string): void {
	const active = activeTurns.get(sessionID);
	if (active !== turn) return;
	active.dynamicContext = active.dynamicContext ? `${active.dynamicContext}\n${context}` : context;
}

function recallOnlyInject(result: HookNotificationResult): string {
	const inject = readContextString(result.dynamicContext) || readContextString(result.inject);
	const notificationInject = readContextString(result.notifications?.inject);
	if (!notificationInject || !inject.endsWith(notificationInject)) return inject;
	return inject.slice(0, -notificationInject.length).trim();
}

function readRuntimeEnv(name: string): string | undefined {
	const runtimeProcess = Reflect.get(globalThis, "process");
	const runtimeEnv =
		runtimeProcess && typeof runtimeProcess === "object" ? Reflect.get(runtimeProcess, "env") : undefined;
	const value = runtimeEnv && typeof runtimeEnv === "object" ? Reflect.get(runtimeEnv, name) : undefined;
	return typeof value === "string" ? value : undefined;
}
function resolveRuntimeWorkspace(): string {
	const runtimeProcess = Reflect.get(globalThis, "process");
	const runtimeEnv =
		runtimeProcess && typeof runtimeProcess === "object" ? Reflect.get(runtimeProcess, "env") : undefined;
	return resolveWorkspacePath({
		env: (runtimeEnv && typeof runtimeEnv === "object" ? runtimeEnv : {}) as NodeJS.ProcessEnv,
	}).path;
}
async function staticFallback(): Promise<string> {
	if ((await resolveTarget({ harness: "opencode" })).remote) return "";
	const dir = readRuntimeEnv("SIGNET_PATH") ?? resolveRuntimeWorkspace();
	return readStaticIdentity(dir) ?? "";
}

async function sessionStartFallback(reason: "offline" | "timeout"): Promise<string> {
	if ((await resolveTarget({ harness: "opencode" })).remote) return "";
	const dir = readRuntimeEnv("SIGNET_PATH") ?? resolveRuntimeWorkspace();
	if (reason === "timeout") {
		return readStaticIdentity(dir, STATIC_IDENTITY_SESSION_START_TIMEOUT_STATUS) ?? "";
	}
	return readStaticIdentity(dir) ?? "";
}

function sessionStartTimeout(): number {
	return resolveSessionStartTimeoutMs(readRuntimeEnv(SESSION_START_TIMEOUT_ENV) ?? readRuntimeEnv(FETCH_TIMEOUT_ENV));
}

function promptSubmitTimeout(): number {
	return resolvePromptSubmitTimeoutMs(readRuntimeEnv(PROMPT_SUBMIT_TIMEOUT_ENV));
}
function extractSessionId(props: Record<string, unknown> | undefined): string | undefined {
	if (!props) return undefined;
	if (typeof props.id === "string") return props.id;
	if (typeof props.sessionID === "string") return props.sessionID;
	if (typeof props.sessionId === "string") return props.sessionId;
	const info = props.info;
	if (typeof info !== "object" || info === null) return undefined;
	const id = Reflect.get(info, "id");
	if (typeof id === "string") return id;
	const sessionID = Reflect.get(info, "sessionID");
	if (typeof sessionID === "string") return sessionID;
	const sessionId = Reflect.get(info, "sessionId");
	if (typeof sessionId === "string") return sessionId;
	return undefined;
}

function extractParentSessionId(props: Record<string, unknown> | undefined): string | undefined {
	if (!props) return undefined;
	if (typeof props.parentID === "string") return props.parentID;
	if (typeof props.parentId === "string") return props.parentId;
	const info = props.info;
	if (typeof info !== "object" || info === null) return undefined;
	const parentID = Reflect.get(info, "parentID");
	if (typeof parentID === "string") return parentID;
	const parentId = Reflect.get(info, "parentId");
	return typeof parentId === "string" ? parentId : undefined;
}

type SessionMessages = NonNullable<Awaited<ReturnType<PluginInput["client"]["session"]["messages"]>>["data"]>;

async function readMessages(oc: PluginInput["client"], sid: string): Promise<SessionMessages> {
	const res = await oc.session.messages({ path: { id: sid }, throwOnError: false });
	return res.data ?? [];
}

function messageText(message: SessionMessages[number]): string {
	return message.parts
		.flatMap((part) => (part.type === "text" ? [stripInternalMemoryContext(part.text ?? "").trim()] : []))
		.filter((text) => text.length > 0)
		.join("\n");
}

function buildTranscript(messages: SessionMessages): string {
	return messages
		.map((message) => ({ role: message.info.role === "user" ? "User" : "Assistant", text: messageText(message) }))
		.filter(({ text }) => text.length > 0)
		.map(({ role, text }) => `${role}: ${text.replace(/\s*\r?\n\s*/g, " ")}`)
		.join("\n");
}

function lastSummary(messages: SessionMessages): string {
	const summary = [...messages].reverse().find(({ info }) => info.role === "assistant" && info.summary === true);
	return summary ? messageText(summary) : "";
}

function lastReply(messages: SessionMessages): { readonly id: string; readonly text: string } | undefined {
	for (const message of [...messages].reverse()) {
		if (message.info.role === "user") return undefined;
		const text = message.info.summary === true ? "" : messageText(message);
		if (text) return { id: message.info.id, text };
	}
	return undefined;
}

function readPartText(part: unknown): string | null {
	if (typeof part !== "object" || part === null) return null;
	const type = Reflect.get(part, "type");
	if (type !== "text") return null;
	const text = Reflect.get(part, "text");
	return typeof text === "string" ? text : null;
}

export const SignetPlugin: Plugin = async ({ directory, client: oc }) => {
	const enabled = readRuntimeEnv("SIGNET_ENABLED") !== "false" && readRuntimeEnv("SIGNET_NO_HOOKS") !== "1";
	if (!enabled) return {};

	const daemonUrl = readRuntimeEnv("SIGNET_DAEMON_URL") ?? DAEMON_URL_DEFAULT;
	const agentId = readRuntimeEnv("SIGNET_AGENT_ID");

	const client = createDaemonClient(daemonUrl);

	let sessionContext = "";
	const sessionSystemPrompts = new Map<string, string>();
	const sessionStartDynamicContexts = new Map<string, string>();
	const startedSessions = new Set<string>();
	const startingSessions = new Map<string, Promise<string>>();
	const parentBySession = new Map<string, string>();
	const recordedReplies = new Map<string, string>();
	const start = await client.postResult<SessionStartResult>(
		"/api/hooks/session-start",
		{
			harness: HARNESS,
			project: directory,
			agentId,
			runtimePath: RUNTIME_PATH,
		},
		sessionStartTimeout(),
	);
	if (start.ok) {
		sessionContext =
			readContextString(start.data.stableSystemPrompt) ||
			readContextString(start.data.inject) ||
			readContextString(start.data.recentContext);
	} else if (start.reason === "timeout") {
		sessionContext = await sessionStartFallback("timeout");
	} else {
		sessionContext = await staticFallback();
	}

	async function ensureSessionStarted(sessionID: string): Promise<string> {
		if (startedSessions.has(sessionID)) return sessionStartDynamicContexts.get(sessionID) ?? "";
		const existing = startingSessions.get(sessionID);
		if (existing) return await existing;

		const startSession = client
			.post<SessionStartResult>(
				"/api/hooks/session-start",
				{
					harness: HARNESS,
					project: directory,
					agentId,
					sessionKey: sessionID,
					parentSessionKey: parentBySession.get(sessionID),
					runtimePath: RUNTIME_PATH,
				},
				sessionStartTimeout(),
			)
			.then((result) => {
				startedSessions.add(sessionID);
				const dynamicContext = readContextString(result?.dynamicContext);
				if (result) {
					sessionSystemPrompts.set(
						sessionID,
						readContextString(result.stableSystemPrompt) ||
							readContextString(result.inject) ||
							readContextString(result.recentContext),
					);
					if (dynamicContext) sessionStartDynamicContexts.set(sessionID, dynamicContext);
				}
				return dynamicContext;
			});
		startingSessions.set(sessionID, startSession);
		try {
			return await startSession;
		} finally {
			startingSessions.delete(sessionID);
		}
	}

	async function refreshNotifications(sessionID: string, hook: string): Promise<void> {
		const turn = activeTurns.get(sessionID) ?? beginTurn(sessionID, undefined, "");
		try {
			const result = await client.post<HookNotificationResult>(
				"/api/hooks/notifications",
				{
					harness: HARNESS,
					hook,
					agentId,
					sessionKey: sessionID,
					project: directory,
				},
				READ_TIMEOUT,
			);
			if (activeTurns.get(sessionID) === turn) {
				turn.notificationInject = readContextString(result?.inject);
			}
		} catch {}
	}

	return {
		"tool.execute.before": async (input): Promise<void> => {
			await refreshNotifications(input.sessionID, "tool.execute.before");
		},

		"tool.execute.after": async (input, output): Promise<void> => {
			if (input.tool !== "skill") return;
			const skillName = typeof input.args?.name === "string" ? input.args.name : "";
			if (!skillName) return;
			const meta = output?.metadata as Record<string, unknown> | undefined;
			const success = !(meta && typeof meta === "object" && "error" in meta);
			void client
				.post("/api/hooks/skill-invocation", {
					harness: HARNESS,
					skillName,
					agentId,
					sessionId: input.sessionID,
					toolUseId: input.callID,
					cwd: directory,
					args: JSON.stringify(input.args),
					success,
					origin: "plugin",
					runtimePath: RUNTIME_PATH,
				})
				.catch(() => {});
		},

		"chat.message": async (input, output): Promise<void> => {
			activeTurns.delete(input.sessionID);

			const userText = output.parts
				.map((part) => readPartText(part))
				.filter((text): text is string => text !== null)
				.join("\n")
				.trim();
			const turn = beginTurn(input.sessionID, input.messageID ?? output.message?.id, userText);
			if (!userText) return;

			try {
				try {
					const startContext = await ensureSessionStarted(input.sessionID);
					if (startContext) appendTurnContext(input.sessionID, turn, startContext);
					sessionStartDynamicContexts.delete(input.sessionID);
				} catch {}

				const result = await client.post<UserPromptSubmitResult>(
					"/api/hooks/user-prompt-submit",
					{
						harness: HARNESS,
						project: directory,
						agentId,
						sessionKey: input.sessionID,
						userMessage: userText,
						runtimePath: RUNTIME_PATH,
					},
					promptSubmitTimeout(),
				);
				if (result) {
					const recallInject = recallOnlyInject(result);
					if (recallInject) appendTurnContext(input.sessionID, turn, recallInject);
					turn.clockContext = readTurnContext(result).clockContext;
					turn.notificationInject =
						readContextString(result.notifications?.dynamicContext) || readContextString(result.notifications?.inject);
				}
			} catch {}
		},
		"experimental.chat.system.transform": async (input, output): Promise<void> => {
			if (!input.sessionID) return;
			let startContext = "";
			try {
				startContext = await ensureSessionStarted(input.sessionID);
			} catch {}
			await refreshNotifications(input.sessionID, "experimental.chat.system.transform");
			const systemPrompt = sessionSystemPrompts.get(input.sessionID) ?? sessionContext;
			const turn = activeTurns.get(input.sessionID);
			const notification = turn?.notificationInject ?? "";
			if (!startContext && !turn?.userText && !notification) return;
			const parts = [systemPrompt, notification].filter((part) => part.trim().length > 0);
			if (parts.length > 0) {
				output.system.push(parts.join("\n"));
			}
		},
		"experimental.text.complete": async (_input, output): Promise<void> => {
			output.text = stripInternalMemoryContext(scrubPromptContext(output.text));
		},
		"experimental.chat.messages.transform": async (_input, output): Promise<void> => {
			for (let index = output.messages.length - 1; index >= 0; index--) {
				const message = output.messages[index];
				if (message == null || message.info.role !== "user") continue;
				const turn = activeTurns.get(message.info.sessionID);
				if (!turn || (!turn.dynamicContext.trim() && !turn.clockContext.trim())) continue;
				if (turn.messageID && message.info.id !== turn.messageID) continue;
				if (!turn.messageID && turn.userText) {
					const messageText = message.parts
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n")
						.trim();
					if (stripInternalMemoryContext(messageText) !== stripInternalMemoryContext(turn.userText)) continue;
				}

				const dynamicContext = turn.dynamicContext.trim();
				const clockContext = turn.clockContext.trim();
				if (!dynamicContext && !clockContext) return;
				const textPart = [...message.parts].reverse().find((part) => part.type === "text");
				if (textPart?.type !== "text") return;
				const normalizedText = stripInternalMemoryContext(stripAppendedClockContext(textPart.text)).trimEnd();
				const providerContent = composeApiUserContent(normalizedText, dynamicContext);
				textPart.text = appendClockContext(providerContent, clockContext);
				return;
			}
		},
		"experimental.session.compacting": async (input, output): Promise<void> => {
			try {
				const result = await client.post<PreCompactionResult>(
					"/api/hooks/pre-compaction",
					{
						harness: HARNESS,
						agentId,
						sessionKey: input.sessionID,
						runtimePath: RUNTIME_PATH,
					},
					READ_TIMEOUT,
				);
				if (result?.guidelines) {
					output.context.push(result.guidelines);
				} else if (sessionContext) {
					output.context.push(sessionContext);
				}
			} catch {}
		},
		event: async ({
			event,
		}: {
			event: {
				type: string;
				properties?: Record<string, unknown>;
			};
		}): Promise<void> => {
			try {
				if (event.type === "session.created") {
					const sid = extractSessionId(event.properties);
					const parent = extractParentSessionId(event.properties);
					if (sid && parent) parentBySession.set(sid, parent);
				}

				if (event.type === "session.idle" || event.type === "session.deleted") {
					const sid = extractSessionId(event.properties);

					let messages: SessionMessages = [];
					if (sid) {
						try {
							messages = await readMessages(oc, sid);
						} catch {}
					}
					const transcript = buildTranscript(messages);
					const reply = lastReply(messages);
					const unrecorded = sid && reply && recordedReplies.get(sid) !== reply.id ? reply : undefined;
					if (sid && unrecorded) recordedReplies.set(sid, unrecorded.id);

					await client
						.post(
							"/api/hooks/session-end",
							{
								harness: HARNESS,
								agentId,
								runtimePath: RUNTIME_PATH,
								reason: event.type,
								sessionKey: sid,
								cwd: directory,
								...(transcript ? { transcript } : {}),
								...(unrecorded ? { lastAssistantMessage: unrecorded.text } : {}),
							},
							WRITE_TIMEOUT,
						)
						.catch((e) => {
							console.warn("[signet] session-end delivery failed:", e);
						});
					if (sid) {
						startedSessions.delete(sid);
						sessionSystemPrompts.delete(sid);
						sessionStartDynamicContexts.delete(sid);
						parentBySession.delete(sid);
						activeTurns.delete(sid);
						if (event.type === "session.deleted") recordedReplies.delete(sid);
					}
				}

				if (event.type === "session.compacted") {
					const sid = extractSessionId(event.properties);
					if (!sid) return;
					activeTurns.delete(sid);
					sessionStartDynamicContexts.delete(sid);
					const summary = lastSummary(await readMessages(oc, sid));
					if (!summary) return;
					await client.post(
						"/api/hooks/compaction-complete",
						{
							harness: HARNESS,
							summary,
							project: directory,
							sessionKey: sid,
							agentId,
							runtimePath: RUNTIME_PATH,
						},
						WRITE_TIMEOUT,
					);
				}
			} catch {}
		},
		tool: createTools(client, agentId),
	};
};

export default SignetPlugin;
