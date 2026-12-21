import { join } from "node:path";
import { readStaticIdentity, resolveWorkspacePath } from "@signet/core";
import { MAX_STOP_REPLY_CHARS, readTurnContext, resolveTarget } from "@signet/sdk/node";
import { emitLifecycleObservation } from "@signet/lifecycle-proof";
import type { DaemonClient } from "./daemon-client.js";
import { readTrimmedRuntimeEnv, readTrimmedString } from "./helpers.js";
import type { PeerContext } from "./peer-context.js";
import type { BaseSessionState, PromptRecall } from "./session-state.js";
import { buildTranscriptFromEntries, replyText, readSessionFileSnapshot } from "./transcript.js";
import type { BaseAgentEndEvent, BaseExtensionContext, BaseSessionEntry } from "./types.js";

export interface SessionStartResult {
	readonly inject?: string;
	readonly recentContext?: string;
	readonly stableSystemPrompt?: string;
	readonly dynamicContext?: string;
	readonly contextHash?: string;
	readonly contextVersion?: number;
}

export interface UserPromptSubmitResult {
	readonly inject?: string;
	readonly dynamicContext?: string;
	readonly clockContext?: string;
	readonly contextHash?: string;
	readonly contextVersion?: number;
	readonly memoryCount?: number;
	readonly sessionKnown?: boolean;
}

export interface SessionRef {
	readonly sessionId: string | undefined;
	readonly sessionFile: string | undefined;
	readonly project: string | undefined;
}

interface SessionEndPayload {
	readonly sessionId: string | undefined;
	readonly agentId: string | undefined;
	readonly transcript: string | undefined;
	readonly reason: string;
	readonly project: string | undefined;
}

export interface LifecycleConfig {
	readonly harness: string;
	readonly runtimePath: string;
	readonly writeTimeout: number;
	readonly promptSubmitTimeout: number;
	readonly excludedCustomTypes: ReadonlySet<string>;
	readonly sessionStartTimeout: () => number;
	readonly staticFallback: (reason: "offline" | "timeout") => string;
}

export interface LifecycleDeps {
	readonly agentId: string | undefined;
	readonly client: DaemonClient;
	readonly state: BaseSessionState;
	readonly config: LifecycleConfig;
	readonly peerContext?: (ctx: BaseExtensionContext) => PeerContext | undefined;
}

export function defaultStaticFallback(_reason: "offline" | "timeout"): string {
	const signetPath = resolveWorkspacePath({
		env: { ...process.env, SIGNET_PATH: readTrimmedRuntimeEnv("SIGNET_PATH") },
		strict: false,
	}).path;
	return readStaticIdentity(signetPath) ?? "";
}

function getSessionEntries(ctx: BaseExtensionContext): ReadonlyArray<BaseSessionEntry> {
	const fromBranch = ctx.sessionManager.getBranch();
	if (Array.isArray(fromBranch) && fromBranch.length > 0) {
		return fromBranch;
	}
	const allEntries = ctx.sessionManager.getEntries();
	return Array.isArray(allEntries) ? allEntries : [];
}

export function contextField(deps: LifecycleDeps, ctx: BaseExtensionContext): { readonly context?: PeerContext } {
	const context = deps.peerContext?.(ctx);
	return context ? { context } : {};
}

export function currentSessionRef(ctx: BaseExtensionContext): SessionRef {
	const header = ctx.sessionManager.getHeader();
	const sessionId = readTrimmedString(ctx.sessionManager.getSessionId()) ?? readTrimmedString(header?.id);
	const sessionFile = readTrimmedString(ctx.sessionManager.getSessionFile());
	const project =
		readTrimmedString(ctx.cwd) ??
		readTrimmedString(header?.cwd) ??
		readTrimmedString(header?.project) ??
		readTrimmedString(header?.workspace);
	return { sessionId, sessionFile, project };
}

async function submitSessionEnd(deps: LifecycleDeps, payload: SessionEndPayload): Promise<boolean> {
	const result = await deps.client.post(
		"/api/hooks/session-end",
		{
			harness: deps.config.harness,
			runtimePath: deps.config.runtimePath,
			reason: payload.reason,
			sessionKey: payload.sessionId,
			sessionId: payload.sessionId,
			agentId: payload.agentId,
			cwd: payload.project,
			...(payload.transcript ? { transcript: payload.transcript } : {}),
		},
		deps.config.writeTimeout,
	);
	return result !== null;
}

export async function flushPendingSessionEnds(deps: LifecycleDeps): Promise<boolean> {
	for (const pending of deps.state.getPendingSessionEnds()) {
		if (deps.state.sessionAlreadyEnded(pending.sessionId)) {
			deps.state.clearPendingSessionEnd(pending.sessionId);
			continue;
		}

		const snapshot = readSessionFileSnapshot(pending.sessionFile, deps.config.excludedCustomTypes);
		if (!snapshot.loaded) {
			await submitSessionEnd(deps, {
				sessionId: pending.sessionId,
				agentId: pending.agentId,
				transcript: undefined,
				reason: pending.reason,
				project: undefined,
			});
			continue;
		}

		const submitted = await submitSessionEnd(deps, {
			sessionId: snapshot.sessionId ?? pending.sessionId,
			agentId: pending.agentId,
			transcript: snapshot.transcript,
			reason: pending.reason,
			project: snapshot.project,
		});
		if (!submitted) continue;

		emitLifecycleObservation({ stage: "session-end", sessionId: pending.sessionId });
		deps.state.markSessionEnded(pending.sessionId);
		deps.state.clearPendingSessionData(pending.sessionId);
		deps.state.clearPendingSessionEnd(pending.sessionId);
	}

	let switchEmitted = false;
	let pendingSwitch = deps.state.getPendingSessionSwitch();
	while (pendingSwitch && deps.state.sessionAlreadyEnded(pendingSwitch.fromSessionId)) {
		emitLifecycleObservation({
			stage: "session-switch",
			fromSessionId: pendingSwitch.fromSessionId,
			toSessionId: pendingSwitch.toSessionId,
		});
		deps.state.clearPendingSessionSwitch();
		switchEmitted = true;
		pendingSwitch = deps.state.getPendingSessionSwitch();
	}
	return switchEmitted;
}

export async function refreshSessionStart(deps: LifecycleDeps, ctx: BaseExtensionContext): Promise<void> {
	const previousSessionId = deps.state.getActiveSessionId();
	const switchEmitted = await flushPendingSessionEnds(deps);

	const session = currentSessionRef(ctx);
	if (previousSessionId && previousSessionId !== session.sessionId) {
		if (!switchEmitted && deps.state.sessionAlreadyEnded(previousSessionId)) {
			emitLifecycleObservation({
				stage: "session-switch",
				fromSessionId: previousSessionId,
				toSessionId: session.sessionId,
			});
		} else if (!deps.state.sessionAlreadyEnded(previousSessionId) && session.sessionId) {
			deps.state.queuePendingSessionSwitch(previousSessionId, session.sessionId);
		}
	}
	deps.state.setActiveSession(session.sessionId, session.sessionFile);
	deps.state.clearSessionEnded(session.sessionId);

	const result = await deps.client.postResult<SessionStartResult>(
		"/api/hooks/session-start",
		{
			harness: deps.config.harness,
			project: session.project,
			agentId: deps.agentId,
			sessionKey: session.sessionId,
			runtimePath: deps.config.runtimePath,
			...contextField(deps, ctx),
		},
		deps.config.sessionStartTimeout(),
	);

	const fallbackContext = result.ok
		? ""
		: (await resolveTarget({ harness: deps.config.harness })).remote || result.status === 401 || result.status === 403
			? ""
			: deps.config.staticFallback(result.reason === "timeout" ? "timeout" : "offline");
	const stableSystemPrompt = result.ok ? readTrimmedString(result.data.stableSystemPrompt) : undefined;
	const dynamicContext = result.ok
		? (readTrimmedString(result.data.dynamicContext) ??
			readTrimmedString(result.data.inject) ??
			readTrimmedString(result.data.recentContext))
		: fallbackContext;
	const firstTurnContext = [stableSystemPrompt, dynamicContext]
		.filter((value): value is string => typeof value === "string" && value.length > 0)
		.join("\n");
	deps.state.setPendingSessionContext(session.sessionId, firstTurnContext);
	emitLifecycleObservation({ stage: "session-start", sessionId: session.sessionId });
}

export async function ensureSessionContext(deps: LifecycleDeps, ctx: BaseExtensionContext): Promise<void> {
	await flushPendingSessionEnds(deps);

	const current = currentSessionRef(ctx);
	if (!current.sessionId) return;
	if (
		current.sessionId === deps.state.getActiveSessionId() &&
		current.sessionFile === deps.state.getActiveSessionFile()
	) {
		return;
	}
	await refreshSessionStart(deps, ctx);
}

export async function recordTurnReply(
	deps: LifecycleDeps,
	event: BaseAgentEndEvent,
	ctx: BaseExtensionContext,
): Promise<void> {
	const session = currentSessionRef(ctx);
	const lastAssistantMessage = replyText(event.messages);
	if (!session.sessionId || !lastAssistantMessage) return;
	const transcript =
		lastAssistantMessage.length > MAX_STOP_REPLY_CHARS
			? buildTranscriptFromEntries(getSessionEntries(ctx), deps.config.excludedCustomTypes)
			: undefined;
	await deps.client.post(
		"/api/hooks/session-end",
		{
			harness: deps.config.harness,
			sessionKey: session.sessionId,
			agentId: deps.agentId,
			cwd: session.project,
			boundary: "turn",
			lastAssistantMessage,
			...(transcript ? { transcript } : {}),
			runtimePath: deps.config.runtimePath,
		},
		deps.config.writeTimeout,
	);
}

export async function endCurrentSession(deps: LifecycleDeps, ctx: BaseExtensionContext, reason: string): Promise<void> {
	await flushPendingSessionEnds(deps);

	const session = currentSessionRef(ctx);
	if (deps.state.sessionAlreadyEnded(session.sessionId)) return;

	const submitted = await submitSessionEnd(deps, {
		sessionId: session.sessionId,
		agentId: deps.agentId,
		transcript: buildTranscriptFromEntries(getSessionEntries(ctx), deps.config.excludedCustomTypes),
		reason,
		project: session.project,
	});
	if (!submitted) return;

	emitLifecycleObservation({ stage: "session-end", sessionId: session.sessionId });
	deps.state.markSessionEnded(session.sessionId);
	deps.state.clearPendingSessionData(session.sessionId);
}

export async function endPreviousSession(
	deps: LifecycleDeps,
	event: { previousSessionFile?: string },
	reason: string,
): Promise<void> {
	const previousSessionFile = readTrimmedString(event.previousSessionFile) ?? deps.state.getActiveSessionFile();
	const previousSnapshot = readSessionFileSnapshot(previousSessionFile, deps.config.excludedCustomTypes);
	const sessionId = previousSnapshot.sessionId ?? deps.state.getActiveSessionId();
	if (deps.state.sessionAlreadyEnded(sessionId)) return;

	if (!previousSnapshot.loaded) {
		if (sessionId) {
			await submitSessionEnd(deps, {
				sessionId,
				agentId: deps.agentId,
				transcript: undefined,
				reason,
				project: undefined,
			});
		}
		if (sessionId && previousSessionFile) {
			deps.state.queuePendingSessionEnd(sessionId, previousSessionFile, deps.agentId, reason);
		}
		return;
	}

	const submitted = await submitSessionEnd(deps, {
		sessionId,
		agentId: deps.agentId,
		transcript: previousSnapshot.transcript,
		reason,
		project: previousSnapshot.project,
	});
	if (!submitted) {
		if (sessionId && previousSessionFile) {
			deps.state.queuePendingSessionEnd(sessionId, previousSessionFile, deps.agentId, reason);
		}
		return;
	}

	emitLifecycleObservation({ stage: "session-end", sessionId });
	deps.state.markSessionEnded(sessionId);
	deps.state.clearPendingSessionData(sessionId);
}

export async function requestNotifications(
	deps: LifecycleDeps,
	ctx: BaseExtensionContext,
	hook: string,
	queue = true,
): Promise<string | undefined> {
	await ensureSessionContext(deps, ctx);
	const session = currentSessionRef(ctx);
	if (!session.sessionId) return undefined;
	const result = await deps.client.post<{ readonly inject?: string }>(
		"/api/hooks/notifications",
		{
			harness: deps.config.harness,
			hook,
			agentId: deps.agentId,
			sessionKey: session.sessionId,
			project: session.project,
			...contextField(deps, ctx),
		},
		deps.config.promptSubmitTimeout,
	);
	const inject = readTrimmedString(result?.inject);
	if (inject && queue) deps.state.queuePendingRecall(session.sessionId, inject);
	return inject;
}

async function submitPrompt(
	deps: LifecycleDeps,
	ctx: BaseExtensionContext,
	session: SessionRef & { readonly sessionId: string },
	prompt: string,
): Promise<PromptRecall | undefined> {
	await ensureSessionContext(deps, ctx);
	const result = await deps.client.post<UserPromptSubmitResult>(
		"/api/hooks/user-prompt-submit",
		{
			harness: deps.config.harness,
			project: session.project,
			agentId: deps.agentId,
			sessionKey: session.sessionId,
			userMessage: prompt,
			runtimePath: deps.config.runtimePath,
			...contextField(deps, ctx),
		},
		deps.config.promptSubmitTimeout,
	);
	if (!result) return undefined;
	emitLifecycleObservation({
		stage: "prompt-submit",
		sessionId: session.sessionId,
		sourceSessionId: session.sessionId,
		targetSessionId: session.sessionId,
	});

	if (result.sessionKnown === false) {
		await refreshSessionStart(deps, ctx);
	}

	const { dynamicContext, clockContext } = readTurnContext(result);
	return { inject: dynamicContext || undefined, clockContext: clockContext || undefined };
}

export function beginPromptSubmit(deps: LifecycleDeps, ctx: BaseExtensionContext, userText: string): void {
	const session = currentSessionRef(ctx);
	const sessionId = session.sessionId;
	if (!sessionId) return;
	deps.state.clearPendingRecall(sessionId);
	deps.state.clearPendingClock(sessionId);

	const prompt = readTrimmedString(userText);
	if (!prompt) return;

	const submit = submitPrompt(deps, ctx, { ...session, sessionId }, prompt);
	submit.catch(() => undefined);
	deps.state.setPendingPromptSubmit(sessionId, submit);
}

export async function settlePromptSubmit(deps: LifecycleDeps, ctx: BaseExtensionContext): Promise<void> {
	const sessionId = currentSessionRef(ctx).sessionId;
	const submit = deps.state.takePendingPromptSubmit(sessionId);
	if (!sessionId || !submit) return;

	const recall = await submit;
	if (recall?.inject) deps.state.queuePendingRecall(sessionId, recall.inject);
	if (recall?.clockContext) deps.state.queuePendingClock(sessionId, recall.clockContext);
}
