import {
	isAgentKnownFenced,
	isAgentKnownFencedWithin,
	isAgentWriteFenceError,
	isAgentWriteFenced,
} from "../../agents/identity/removal";
import { classifyCoreIsolationError, rethrowCoreIsolationError } from "../../auth/write-destination";
import { failure } from "../../auth/identity-middleware";
import type { ReadScope } from "../../recall/scope/read-scope";
import { readPendingResponse } from "../../db/integrity/read-pending";
import { principalMessageReadScope } from "../../auth/message-read-scope";
import { gateMessageRead, watchMessages } from "../../recall/scope/relabel-gate";
import {
	getHookUploadForSessionEnd,
	hookUploadResult,
	HookUploadMissing,
	type HookUploadEndState,
} from "../../transcripts/capture/hook-uploads";
import {
	captureUnavailableResponse,
	registerHookUploadRoutes,
	isHookUploadCallerError,
	hookUploadErrorResponse,
} from "./hook-upload-routes";
import { withStopAdmission } from "../hooks/stop-admission";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { emptyHookRecallResponse, hashPromptContext, withHookRecallCompat } from "@signet/core";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { requestedAgentId, resolveAgentId, resolveDaemonAgentId } from "../../agents/identity/agent-id";
import { resolveHookReadScope } from "../hooks/read-scope";
import { publicRecallResponse } from "../../recall/search/public-response";
import {
	aggregateRecall,
	parseAggregateRecallBudget,
	readAggregateRecallBudgetInput,
} from "../../recall/search/aggregate-recall";
import { checkScope, requirePermission, requireRateLimit } from "../../auth";
import {
	boardAuthorAudience,
	claimBoardActivityNotices,
	createBoardEventVisibility,
	resolveBoardViewer,
} from "../../agents/board/board";
import {
	admissionKey,
	type ConcurrencyAdmission,
	createConcurrencyAdmission,
} from "../../runtime/concurrency/admission";
import {
	type AcpDeliveryAttempt,
	type AgentMessage,
	type AgentPresence,
	AgentMessageCapacityError,
	AgentMessageNotFoundError,
	type AgentMessageType,
	acknowledgeAgentMessage,
	continueAgentSession,
	currentSessionKey,
	claimAcpMessageDelivery,
	completeAcpMessageDelivery,
	createAgentMessageAsync,
	INACTIVE_TARGET_SESSION,
	listAgentPresenceForSession,
	getAgentPresenceForSessionAgent,
	listAgentMessagePage,
	listAgentMessages,
	listAgentPresence,
	relayMessageViaAcp,
	removeAgentPresence,
	subscribeCrossAgentEvents,
	touchAgentPresence,
	upsertAgentPresence,
} from "../../agents/cross-agent/messages";
import {
	type AgentPresenceContextPatch,
	contextFromProject,
	parsePresenceContext,
} from "../../agents/cross-agent/context";
import {
	canViewSessionOf,
	INSPECT_DEFAULT_MESSAGES,
	INSPECT_MAX_MESSAGES,
	readTranscriptTail,
	resolvePresenceAudience,
} from "../../agents/cross-agent/inspect";
import {
	consumeSessionEndWake,
	MAX_WAKE_RELEASE_IDS,
	MAX_WAKE_WAIT_MS,
	releaseDirectMessageWakes,
	releaseWakeClaimsWithRetry,
	waitForDirectMessageWake,
	wasWokenSince,
} from "../../agents/cross-agent/wake";
import { getDbAccessor } from "../../db/owner/accessor";
import { DbOwnerError, isDbOwnerUnavailable } from "../../db/owner/client";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { isolationPrincipal } from "../../auth/principal";
import { z } from "zod";
import { fetchEmbedding } from "../../inference/embeddings/fetch";
import type { EmbeddingRole } from "../../embeddings/index/profile";
import {
	type CheckpointExtractRequest,
	handleCheckpointExtract,
	handlePreCompaction,
	handleSessionEnd,
	handleSessionStart,
	handleStop,
	handleSynthesisRequest,
	handleUserPromptSubmit,
	type PreCompactionRequest,
	type RecallRequest,
	type RememberRequest,
	resetSessionStartDedupe,
	type SessionEndRequest,
	type SessionStartRequest,
	type StopResponse,
	type SynthesisRequest,
	type UserPromptSubmitRequest,
} from "../hooks/hooks.js";
import { getInferenceRouterOrNull } from "../../inference/router/router";
import { logger } from "../../runtime/logging/logger";
import { type EmbeddingConfig, loadMemoryConfig } from "../../config/memory-config";
import { normalizeMarkdownBody } from "../../sources/lifecycle/artifact-body";
import { writeCompactionArtifact } from "../../sources/lifecycle/memory-lineage.js";
import { hybridRecall, type RecallParams } from "../../recall/search/memory-search";
import {
	appendNotificationInject,
	type BoardActivityNotice,
	collectCrossAgentNotifications,
	type HookNotificationsBlock,
	isNotificationCompatibleHook,
} from "../../agents/cross-agent/notifications";
import { getSynthesisWorker, readLastSynthesisTime } from "../../workers";
import { DEFAULT_SYNTHESIS_WORKER_CONFIG } from "../../workers/synthesis/worker";
import {
	normalizePipelineCause,
	type PipelineCauseFamily,
	recordPipelineOperation,
} from "../../runtime/logging/pipeline-operation";
import { effectiveRecallLimit, recordRecallAttempt, recordRecallOutcome } from "../../telemetry/search/recall";
import { respondInvalid, respondOutcome } from "../server/outcome";
import { JsonBodyError, jsonBody } from "../server/request-body";
import { reportReadResult } from "../server/request-read";
import { isNoiseSession, isTempProject } from "../../sessions/noise";
import { advanceRecallContextEpochAsync } from "../../recall/context/session-recall-dedupe";
import { recallSessionKey } from "../../sessions/start-state";
import {
	claimSession,
	clearEndedSession,
	getActiveSessions,
	getEndedSession,
	getSessionPath,
	hasSession,
	isSessionBypassed,
	markSessionEnded,
	normalizeSessionKey,
	type RuntimePath,
	releaseSession,
	renewSession,
} from "../../sessions/tracker.js";
import { updateTranscriptLifecycle } from "../../transcripts/store/lifecycle";
import {
	readTranscriptCaptureJobScopeAsync,
	readStoredSessionScopesAsync,
	storedSessionScopeKey,
} from "../../transcripts/store/session-transcripts";
import { ensureAgentRegistered } from "../../agents/identity/agent-id";
import { reportSkillInvocation } from "../../transcripts/capture/skill-invocations";
import { openBoundedSse } from "../server/sse-stream.js";
import { validateTemporalTimeOptions } from "../../recall/temporal/recall";
import { getTranscriptCaptureJobStatus, retryDeadCaptureJob } from "../../transcripts/capture/worker";
import { scheduleTranscriptSkillScan } from "../../transcripts/capture/skill-transcript-scan";
import { normalizeSessionBoundaryReason } from "../../sessions/end-state";
import { isRetryableWritePressure, transcriptCapturePressureReason } from "../../db/maintenance/write-pressure";
import { autoConnectGraphiq } from "./graphiq-routes.js";
import {
	AGENTS_DIR,
	bindAbort,
	authConfig,
	authCrossAgentMessageLimiter,
	authRecallLlmLimiter,
	getCurrentMemoryDbPath,
	harnessLastSeen,
	workspaceRoots,
} from "./state";
import {
	parseOptionalBoolean,
	parseOptionalInt,
	parseOptionalString,
	readOptionalJsonObject,
	resolveScopedAgentId,
	resolveScopedProject,
	resolveWriteProject,
	shouldEnforceAuthScope,
	toRecord,
	authorizeSessionRead,
	readableSessionPresence,
	validateSessionControl,
} from "./utils";

async function checkTranscriptLifecycle(input: Parameters<typeof updateTranscriptLifecycle>[0]): Promise<void> {
	try {
		await updateTranscriptLifecycle(input);
	} catch (error) {
		if (!isDbOwnerUnavailable(error)) throw error;
		logger.warn("hooks", "Transcript lifecycle check unavailable; owner admission still enforces deletion", {
			action: input.action,
			error: error.message,
		});
	}
}

export function stampHarness(harness: string | undefined): void {
	if (harness) {
		harnessLastSeen.set(harness, new Date().toISOString());
	}
}
export function preferHookRecallCause(
	current: PipelineCauseFamily | undefined,
	candidate: PipelineCauseFamily,
): PipelineCauseFamily {
	if (candidate === "provider_unavailable") return candidate;
	return current ?? candidate;
}

async function recordHookRecallOperation(handler: () => Promise<Response>): Promise<Response> {
	const startedAt = Date.now();
	try {
		const response = await handler();
		const status = response.status;
		const skipped = response.headers.get("x-signet-operation-skipped") === "1";
		const degraded = response.headers.get("x-signet-operation-degraded") === "1";
		const cause = response.headers.get("x-signet-operation-cause") as PipelineCauseFamily | null;
		response.headers.delete("x-signet-operation-skipped");
		response.headers.delete("x-signet-operation-degraded");
		response.headers.delete("x-signet-operation-cause");
		const failed = status >= 400 ? 1 : 0;
		const partial = degraded ? 1 : 0;
		recordPipelineOperation({
			operationClass: "recall",
			outcome: failed > 0 ? "failed" : skipped ? "skipped" : partial > 0 ? "partial" : "completed",
			accepted: failed > 0 || skipped ? 0 : 1,
			skipped: skipped ? 1 : 0,
			retried: 0,
			failed,
			durationMs: Date.now() - startedAt,
			queueAgeMs: 0,
			causeFamily:
				failed > 0
					? (cause ?? normalizePipelineCause({ status }))
					: partial > 0
						? (cause ?? "provider_unavailable")
						: undefined,
		});
		return response;
	} catch (error) {
		recordPipelineOperation({
			operationClass: "recall",
			outcome: "failed",
			accepted: 0,
			skipped: 0,
			retried: 0,
			failed: 1,
			durationMs: Date.now() - startedAt,
			queueAgeMs: 0,
			causeFamily: normalizePipelineCause(error),
		});
		throw error;
	}
}
function resolveRuntimePath(c: Context, body?: { runtimePath?: string }): RuntimePath | undefined {
	const header = c.req.header("x-signet-runtime-path");
	const val = header || body?.runtimePath;
	if (val === "plugin" || val === "legacy") return val;
	return undefined;
}
function checkSessionClaim(
	c: Context,
	sessionKey: string | undefined,
	runtimePath: RuntimePath | undefined,
	agentId = "default",
): Response | null {
	if (!sessionKey || !runtimePath) return null;

	const owner = getSessionPath(sessionKey, agentId);
	if (owner && owner !== runtimePath) {
		return c.json({ error: `session claimed by ${owner} path` }, 409) as unknown as Response;
	}
	return null;
}

function claimAutomaticSessionOrSkip(
	sessionKey: string | undefined,
	runtimePath: RuntimePath | undefined,
	agentId: string,
	harness: string | undefined,
	hook: string,
	noop: Record<string, unknown>,
): Record<string, unknown> | null {
	if (!sessionKey || !runtimePath) return null;

	const claim = claimSession(sessionKey, runtimePath, agentId, harness);
	if (claim.ok) return null;

	logger.info("hooks", "Duplicate runtime hook skipped", {
		hook,
		sessionKey,
		runtimePath,
		claimedBy: claim.claimedBy,
	});
	return {
		...noop,
		skipped: true,
		duplicateRuntimePath: true,
		claimedBy: claim.claimedBy,
	};
}

function skipConflictingSessionEnd(
	sessionKey: string | undefined,
	runtimePath: RuntimePath | undefined,
	agentId = "default",
): Record<string, unknown> | null {
	if (!sessionKey || !runtimePath) return null;
	const ended = getEndedSession(sessionKey, agentId);
	if (ended && !ended.runtimePath) return null;
	if (ended) {
		logger.info("hooks", "Duplicate session-end skipped", {
			sessionKey,
			runtimePath,
			endedBy: ended.runtimePath,
		});
		return {
			memoriesSaved: 0,
			skipped: true,
			duplicateSessionEnd: true,
			endedBy: ended.runtimePath ?? "unknown",
		};
	}
	const owner = getSessionPath(sessionKey, agentId);
	if (!owner || owner === runtimePath) return null;

	logger.info("hooks", "Duplicate runtime session-end skipped", {
		sessionKey,
		runtimePath,
		claimedBy: owner,
	});
	return {
		memoriesSaved: 0,
		skipped: true,
		duplicateRuntimePath: true,
		claimedBy: owner,
	};
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIsoTimestamp(value: unknown, field = "createdAt"): { value?: string; error?: string } {
	const text = parseOptionalString(value);
	if (!text) return {};
	if (!ISO_TIMESTAMP_RE.test(text)) return { error: `${field} must be an ISO timestamp` };
	const ms = Date.parse(text);
	if (!Number.isFinite(ms)) return { error: `${field} must be a valid timestamp` };
	return { value: new Date(ms).toISOString() };
}

function parseOptionalNonNegativeInt(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isInteger(value) && value >= 0 ? value : undefined;
	}
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	if (!/^\d+$/.test(text)) return undefined;
	const parsed = Number(text);
	return Number.isSafeInteger(parsed) ? parsed : undefined;
}
function isInternalCall(c: Context): boolean {
	return c.req.header("x-signet-no-hooks") === "1";
}
type HookContextResult =
	| { readonly ok: true; readonly patch: AgentPresenceContextPatch | undefined }
	| { readonly ok: false; readonly response: Response };

async function resolveHookContext(
	c: Context,
	raw: unknown,
	sessionKey: string | undefined,
	agentId: string,
): Promise<HookContextResult> {
	if (raw === undefined || typeof raw === "string") return { ok: true, patch: undefined };
	const parsed = parsePresenceContext(raw);
	if (!parsed.ok) return { ok: false, response: c.json({ error: parsed.error }, 400) };
	if (parsed.patch && sessionKey) {
		const binding = await validateSessionControl(c, sessionKey, agentId, { context: "sessionKey" });
		if (!binding.ok) return { ok: false, response: c.json({ error: binding.error }, 403) };
	}
	return { ok: true, patch: parsed.patch };
}

function hookContextDefaults(...candidates: readonly (string | undefined)[]): AgentPresenceContextPatch | undefined {
	for (const candidate of candidates) {
		const found = contextFromProject(candidate);
		if (found) return found;
	}
	return undefined;
}

function checkBypass(body?: { sessionKey?: string; sessionId?: string; agentId?: string }): boolean {
	const key = body?.sessionKey ?? body?.sessionId;
	if (!key) return false;
	return isSessionBypassed(key, resolveAgentId({ agentId: body?.agentId, sessionKey: key }));
}

async function messageReadScope(c: Context): Promise<ReadScope> {
	return principalMessageReadScope(c.get("principal"), Boolean(c.get("organization")));
}
interface HookNotificationContext {
	readonly readScope: ReadScope;
	readonly harness: string;
	readonly hook: string;
	readonly agentId: string;
	readonly sessionKey?: string;
}

async function boardNoticesForHook(context: HookNotificationContext): Promise<readonly BoardActivityNotice[]> {
	try {
		return await claimBoardActivityNotices({ agentId: context.agentId, sessionKey: context.sessionKey });
	} catch (error) {
		logger.warn("board", "Board activity notices unavailable for hook", {
			hook: context.hook,
			agentId: context.agentId,
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

async function visibleNotifications(
	input: Parameters<typeof collectCrossAgentNotifications>[0],
	claimBoard?: () => Promise<readonly BoardActivityNotice[]>,
): Promise<ReturnType<typeof collectCrossAgentNotifications>> {
	const watch = await watchMessages(input.readScope, input.agentId);
	const notifications = watch.held
		? null
		: collectCrossAgentNotifications({ ...input, boardNotices: await claimBoard?.() });
	return notifications === null || (await watch.changed())
		? collectCrossAgentNotifications({ ...input, withholdMessages: true })
		: notifications;
}

async function withCrossAgentNotifications<T extends object>(
	result: T & {
		readonly inject?: string;
		readonly dynamicContext?: string;
		readonly contextHash?: string;
		readonly clockContext?: string;
	},
	context: HookNotificationContext,
	collected?: HookNotificationsBlock | null,
): Promise<
	T & {
		readonly inject: string;
		readonly dynamicContext?: string;
		readonly contextHash?: string;
		readonly clockContext?: string;
		readonly notifications?: HookNotificationsBlock;
	}
> {
	const notifications =
		collected === undefined ? await visibleNotifications(context, () => boardNoticesForHook(context)) : collected;
	const inject = notifications ? appendNotificationInject(result.inject, notifications) : (result.inject ?? "");
	const dynamicContext =
		result.dynamicContext === undefined
			? undefined
			: notifications
				? appendNotificationInject(result.dynamicContext, notifications)
				: result.dynamicContext;
	const dynamicFields = dynamicContext === undefined ? {} : { dynamicContext };
	if (!notifications) return { ...result, inject, ...dynamicFields };
	if (typeof result.contextHash !== "string") return { ...result, inject, ...dynamicFields, notifications };
	return {
		...result,
		inject,
		...dynamicFields,
		contextHash: hashPromptContext(inject),
		notifications,
	};
}

export function listLiveSessions(agentId: string): Array<{
	key: string;
	runtimePath: string;
	claimedAt: string;
	expiresAt: string | null;
	bypassed: boolean;
}> {
	const byKey = new Map<
		string,
		{ key: string; runtimePath: string; claimedAt: string; expiresAt: string | null; bypassed: boolean }
	>(
		getActiveSessions()
			.filter((s) => s.agentId === agentId)
			.map((session) => [session.key, session] as const),
	);

	for (const presence of listAgentPresence({ limit: Number.MAX_SAFE_INTEGER })) {
		if (presence.agentId !== agentId) continue;
		if (!presence.sessionKey) continue;
		const key = normalizeSessionKey(presence.sessionKey);
		if (byKey.has(key)) continue;
		byKey.set(key, {
			key,
			runtimePath: presence.runtimePath ?? "unknown",
			claimedAt: presence.startedAt,
			expiresAt: null,
			bypassed: isSessionBypassed(key, agentId),
		});
	}
	return [...byKey.values()].sort((a, b) => b.claimedAt.localeCompare(a.claimedAt));
}
function registerSessionStart(app: Hono): void {
	app.post("/api/hooks/session-start", async (c) => {
		if (isInternalCall(c)) {
			return c.json({ inject: "", stableSystemPrompt: "", dynamicContext: "", memories: [] });
		}
		let recallAttempted = false;
		let recallOutcomeRecorded = false;
		try {
			const body = (await jsonBody(c)()) as SessionStartRequest;

			if (!body.harness) {
				return c.json({ error: "harness is required" }, 400);
			}

			const runtimePath = resolveRuntimePath(c, body);
			if (body.claimOnly === true && !runtimePath) {
				return c.json({ error: "claimOnly requires a runtime path" }, 400);
			}
			if (body.claimOnly === true && !body.sessionKey) {
				return respondInvalid(c, "sessionKey", "claimOnly requires a sessionKey");
			}
			if (runtimePath) body.runtimePath = runtimePath;

			const requestedAgentId = resolveAgentId({
				agentId: parseOptionalString(body.agentId),
				sessionKey: body.sessionKey,
			});
			const scopedAgent = resolveScopedAgentId(c, requestedAgentId, "default");
			if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
			if (await isAgentKnownFenced(scopedAgent.agentId)) return c.json({ error: "agent_write_fenced" }, 409);
			body.agentId = scopedAgent.agentId;

			const startContext = await resolveHookContext(
				c,
				body.context,
				parseOptionalString(body.sessionKey),
				scopedAgent.agentId,
			);
			if (!startContext.ok) return startContext.response;
			const startBinding = await validateSessionControl(c, body.sessionKey, scopedAgent.agentId, {
				context: "sessionKey",
				project: parseOptionalString(body.project),
			});
			if (!startBinding.ok) return c.json({ error: startBinding.error }, 403);
			body.project = startBinding.project;

			if (body.sessionKey && runtimePath) {
				const claim = claimSession(body.sessionKey, runtimePath, scopedAgent.agentId, body.harness);
				if (!claim.ok) {
					return c.json(
						{
							error: `session claimed by ${claim.claimedBy} path`,
						},
						409,
					);
				}
			}

			if (body.sessionKey)
				await checkTranscriptLifecycle({
					agentId: scopedAgent.agentId,
					sessionKey: normalizeSessionKey(body.sessionKey),
					action: "start",
				});

			upsertAgentPresence({
				sessionKey: parseOptionalString(body.sessionKey),
				agentId: scopedAgent.agentId,
				harness: body.harness,
				project: parseOptionalString(body.project),
				runtimePath,
				provider: body.harness,
				context: startContext.patch,
				contextDefaults: hookContextDefaults(body.cwd, parseOptionalString(body.project)),
			});

			stampHarness(body.harness);

			try {
				autoConnectGraphiq(parseOptionalString(body.project));
			} catch {}

			if (checkBypass(body)) {
				return c.json({ inject: "", stableSystemPrompt: "", dynamicContext: "", memories: [], bypassed: true });
			}

			if (body.claimOnly === true) {
				return c.json({ sessionKnown: true });
			}

			recordRecallAttempt("prompt_injection");
			recallAttempted = true;
			const noticeContext: HookNotificationContext = {
				readScope: await messageReadScope(c),
				harness: body.harness,
				hook: "SessionStart",
				agentId: scopedAgent.agentId,
				sessionKey: parseOptionalString(body.sessionKey),
			};
			let notices: HookNotificationsBlock | null | undefined;
			const result = await handleSessionStart(
				{ ...body, author: c.get("author") },
				await resolveHookReadScope(c, scopedAgent.agentId, { useDefaultReadAgent: true }),
				async () => {
					notices = await visibleNotifications(noticeContext, () => boardNoticesForHook(noticeContext));
					return notices;
				},
			);
			const response = await withCrossAgentNotifications(result, noticeContext, notices);
			recordRecallOutcome({
				surface: "prompt_injection",
				resultCount: result.memories.length,
				delivery: result.memories.length > 0 ? "injected" : "not_delivered",
			});
			recallOutcomeRecorded = true;
			return c.json(response);
		} catch (e) {
			if (recallAttempted && !recallOutcomeRecorded) {
				recordRecallOutcome({ surface: "prompt_injection", error: true, delivery: "not_delivered" });
			}
			if (isDbOwnerUnavailable(e) && e.code === "STALE_EPOCH") return c.json({ error: e.message, code: e.code }, 503);
			if (isRetryableWritePressure(e)) {
				return captureUnavailableResponse(c, {
					error: "Write pressure; retry the session start",
					reason: transcriptCapturePressureReason(e),
					code: isDbOwnerUnavailable(e) ? String(e.code) : undefined,
				});
			}
			rethrowCoreIsolationError(e);
			logger.error("hooks", "Session start hook failed", e as Error);
			return c.json({ error: "Hook execution failed" }, 500);
		}
	});
}
export const PROMPT_SUBMIT_MAX_IN_FLIGHT = 8;

export type PromptSubmitAdmission = ConcurrencyAdmission;

export function createPromptSubmitAdmission(maxInFlight: number): PromptSubmitAdmission {
	return createConcurrencyAdmission(maxInFlight);
}

let promptSubmitAdmission: PromptSubmitAdmission = createPromptSubmitAdmission(PROMPT_SUBMIT_MAX_IN_FLIGHT);
export function __setPromptSubmitAdmissionForTests(admission: PromptSubmitAdmission | null): void {
	promptSubmitAdmission = admission ?? createPromptSubmitAdmission(PROMPT_SUBMIT_MAX_IN_FLIGHT);
}
function captureScopeDenial(c: Context, error: string): Response {
	return c.json({ error, ...(error === "agent_binding_conflict" ? { code: error } : {}) }, 403);
}

function hookRefusal(c: Context, error: unknown): Response | undefined {
	if (isAgentWriteFenceError(error)) return c.json({ error: "agent_write_fenced" }, 409);
	const denied = classifyCoreIsolationError(error);
	return denied && failure(c, denied);
}

function registerUserPromptSubmit(app: Hono): void {
	app.post("/api/hooks/user-prompt-submit", async (c) => {
		if (isInternalCall(c)) {
			return c.json({ inject: "", dynamicContext: "", memoryCount: 0 });
		}
		try {
			const body = (await jsonBody(c)()) as UserPromptSubmitRequest;

			const hasUserMessage = typeof body.userMessage === "string" && body.userMessage.trim().length > 0;
			const hasUserPrompt = typeof body.userPrompt === "string" && body.userPrompt.trim().length > 0;

			if (!body.harness || (!hasUserMessage && !hasUserPrompt)) {
				return c.json({ error: "harness and userMessage or userPrompt are required" }, 400);
			}

			const runtimePath = resolveRuntimePath(c, body);
			if (runtimePath) body.runtimePath = runtimePath;

			const sessionKey = parseOptionalString(body.sessionKey);
			const requestedAgentId = resolveAgentId({ agentId: parseOptionalString(body.agentId), sessionKey });
			const scopedAgent = resolveScopedAgentId(c, requestedAgentId, "default");
			if (scopedAgent.error) return captureScopeDenial(c, scopedAgent.error);
			if (await isAgentKnownFenced(scopedAgent.agentId)) return c.json({ error: "agent_write_fenced" }, 409);
			const agentId = scopedAgent.agentId;
			body.agentId = agentId;
			const promptContext = await resolveHookContext(c, body.context, sessionKey, agentId);
			if (!promptContext.ok) return promptContext.response;
			const promptBinding = await validateSessionControl(c, sessionKey, agentId, {
				context: "sessionKey",
				project: parseOptionalString(body.project),
			});
			if (!promptBinding.ok) return c.json({ error: promptBinding.error }, 403);
			body.project = promptBinding.project;
			const known = sessionKey ? hasSession(sessionKey, agentId) : false;
			const duplicate = claimAutomaticSessionOrSkip(
				sessionKey,
				runtimePath,
				agentId,
				body.harness,
				"user-prompt-submit",
				{
					inject: "",
					dynamicContext: "",
					memoryCount: 0,
					sessionKnown: known,
				},
			);
			if (duplicate) {
				return c.json(duplicate);
			}
			if (sessionKey) {
				const touched = touchAgentPresence(sessionKey, agentId, {
					context: promptContext.patch,
					contextDefaults: hookContextDefaults(parseOptionalString(body.project)),
				});
				if (!touched) {
					upsertAgentPresence({
						sessionKey,
						agentId,
						harness: body.harness,
						project: parseOptionalString(body.project),
						runtimePath,
						provider: body.harness,
						context: promptContext.patch,
						contextDefaults: hookContextDefaults(parseOptionalString(body.project)),
					});
				}
			} else {
				upsertAgentPresence({
					agentId,
					harness: body.harness,
					project: parseOptionalString(body.project),
					runtimePath,
					provider: body.harness,
					context: promptContext.patch,
					contextDefaults: hookContextDefaults(parseOptionalString(body.project)),
				});
			}

			stampHarness(body.harness);

			if (checkBypass(body)) {
				return c.json({ inject: "", dynamicContext: "", memoryCount: 0, bypassed: true });
			}

			const release = await promptSubmitAdmission.acquire(admissionKey(c), c.req.raw.signal);
			if (typeof release !== "function" || c.req.raw.signal.aborted) {
				if (typeof release === "function") release();
				c.header("Retry-After", String(typeof release === "function" ? 1 : release.retryAfter));
				return c.json(
					{
						error: `Too many concurrent prompt submissions (max ${promptSubmitAdmission.maxInFlight}); retry shortly`,
						reason: "admission",
					},
					503,
				);
			}
			let result: Awaited<ReturnType<typeof handleUserPromptSubmit>>;
			try {
				result = await handleUserPromptSubmit({ ...body, author: c.get("author") }, undefined, {
					principal: c.get("principal"),
					project: parseOptionalString(c.get("auth")?.claims?.scope?.project),
					readScope: await resolveHookReadScope(c, agentId, { useDefaultReadAgent: true }),
				});
			} finally {
				release();
			}
			return c.json(
				await withCrossAgentNotifications(
					{ ...result, sessionKnown: known },
					{
						harness: body.harness,
						hook: "UserPromptSubmit",
						readScope: await messageReadScope(c),
						agentId,
						sessionKey,
					},
				),
			);
		} catch (e) {
			rethrowCoreIsolationError(e);
			logger.error("hooks", "User prompt submit hook failed", e as Error);
			return c.json({ error: "Hook execution failed" }, 500);
		}
	});
}
function registerNotifications(app: Hono): void {
	app.post("/api/hooks/notifications", async (c) => {
		if (isInternalCall(c)) return c.json({ inject: "" });
		const denied = await requirePermission("recall", authConfig)(c, () => Promise.resolve());
		if (denied) return denied;

		try {
			const payload = await readOptionalJsonObject(c);
			if (payload === null) return c.json({ error: "invalid request body" }, 400);
			const harness = parseOptionalString(payload.harness);
			const hook = parseOptionalString(payload.hook);
			if (!harness || !hook) return c.json({ error: "harness and hook are required" }, 400);
			if (!isNotificationCompatibleHook(harness, hook)) {
				return c.json({ error: `hook '${hook}' is not notification-compatible for harness '${harness}'` }, 400);
			}

			const sessionKey = parseOptionalString(payload.sessionKey);
			const requestedAgentId = resolveAgentId({ agentId: parseOptionalString(payload.agentId), sessionKey });
			const scopedAgent = resolveScopedAgentId(c, requestedAgentId, "default");
			if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
			if (await isAgentKnownFencedWithin(scopedAgent.agentId, NOTIFICATION_FENCE_WAIT_MS))
				return c.json({ error: "agent_write_fenced" }, 409);
			const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, {
				context: "sessionKey",
				project: parseOptionalString(payload.project),
			});
			if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);
			if (sessionKey && isSessionBypassed(sessionKey, scopedAgent.agentId)) {
				return c.json({ inject: "", bypassed: true });
			}

			const noticeContext = await resolveHookContext(c, payload.context, sessionKey, scopedAgent.agentId);
			if (!noticeContext.ok) return noticeContext.response;
			if (sessionKey) {
				const touched = touchAgentPresence(sessionKey, scopedAgent.agentId, { context: noticeContext.patch });
				if (!touched) {
					upsertAgentPresence({
						sessionKey,
						agentId: scopedAgent.agentId,
						harness,
						project: sessionError.project,
						provider: harness,
						context: noticeContext.patch,
						contextDefaults: hookContextDefaults(sessionError.project),
					});
				}
			}
			stampHarness(harness);

			const notifications = await visibleNotifications({
				readScope: await messageReadScope(c),
				harness,
				hook,
				agentId: scopedAgent.agentId,
				sessionKey,
			});
			return notifications ? c.json({ inject: notifications.inject, notifications }) : c.json({ inject: "" });
		} catch (error) {
			rethrowCoreIsolationError(error);
			logger.error("hooks", "Notification hook failed", error instanceof Error ? error : new Error(String(error)));
			return c.json({ error: "Hook execution failed" }, 500);
		}
	});
}
function registerDirectMessageWake(app: Hono): void {
	app.post("/api/cross-agent/wake", async (c) => {
		if (isInternalCall(c)) return c.json({ wake: false, reason: "timeout" });
		const payload = await readOptionalJsonObject(c);
		if (payload === null) return c.json({ error: "invalid request body" }, 400);
		const harness = parseOptionalString(payload.harness);
		const sessionKey = parseOptionalString(payload.sessionKey);
		if (!harness || !sessionKey) return c.json({ error: "harness and sessionKey are required" }, 400);
		const rawWait = payload.waitMs;
		if (rawWait !== undefined && (typeof rawWait !== "number" || !Number.isFinite(rawWait) || rawWait < 0)) {
			return c.json({ error: "waitMs must be a non-negative number" }, 400);
		}
		const waitMs = Math.min(MAX_WAKE_WAIT_MS, typeof rawWait === "number" ? rawWait : MAX_WAKE_WAIT_MS);
		for (const field of ["busy", "persistent"] as const) {
			if (payload[field] !== undefined && typeof payload[field] !== "boolean") {
				return c.json({ error: `${field} must be a boolean` }, 400);
			}
		}
		if (payload.continuesSessionKey !== undefined && typeof payload.continuesSessionKey !== "string") {
			return c.json({ error: "continuesSessionKey must be a string" }, 400);
		}
		const persistent = payload.persistent === true;
		const continuesSessionKey = parseOptionalString(payload.continuesSessionKey);
		const scopedAgent = resolveCrossAgentScope(c, parseOptionalString(payload.agentId), sessionKey);
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
		const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, {
			context: "sessionKey",
			project: parseOptionalString(payload.project),
		});
		if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);
		if (continuesSessionKey) {
			const continued = await validateSessionControl(c, continuesSessionKey, scopedAgent.agentId, {
				context: "continuesSessionKey",
			});
			if (!continued.ok) return c.json({ error: continued.error }, 403);
		}
		if (isSessionBypassed(sessionKey, scopedAgent.agentId)) {
			return c.json({ wake: false, reason: "bypassed", retryAfterMs: 300_000 });
		}

		if (await isAgentKnownFenced(scopedAgent.agentId)) return c.json({ error: "agent_write_fenced" }, 409);
		const wakeContext = await resolveHookContext(c, payload.context, sessionKey, scopedAgent.agentId);
		if (!wakeContext.ok) return wakeContext.response;
		const touched = touchAgentPresence(sessionKey, scopedAgent.agentId, { context: wakeContext.patch, persistent });
		if (!touched) {
			upsertAgentPresence({
				sessionKey,
				agentId: scopedAgent.agentId,
				harness,
				project: sessionError.project,
				provider: harness,
				persistent,
				context: wakeContext.patch,
				contextDefaults: hookContextDefaults(sessionError.project),
			});
		}
		stampHarness(harness);

		try {
			if (continuesSessionKey) {
				await continueAgentSession({
					agentId: scopedAgent.agentId,
					fromSessionKey: continuesSessionKey,
					toSessionKey: sessionKey,
				});
			}
			const held = await watchMessages(await messageReadScope(c), scopedAgent.agentId);
			if (held.held) return c.json({ wake: false, reason: "timeout", retryAfterMs: 30_000 });
			const result = await waitForDirectMessageWake({
				readScope: () => messageReadScope(c),
				agentId: scopedAgent.agentId,
				sessionKey,
				harness,
				busy: payload.busy === true,
				waitMs,
				signal: c.req.raw.signal,
			});
			if (result.wake && !c.req.raw.signal.aborted) clearEndedSession(sessionKey, scopedAgent.agentId);
			if (result.wake && c.req.raw.signal.aborted) {
				await releaseWakeClaimsWithRetry({
					agentId: scopedAgent.agentId,
					sessionKey,
					messageIds: result.messageIds,
				});
				return c.json({ wake: false, reason: "aborted" });
			}
			if (result.wake && (await held.changed())) {
				await releaseWakeClaimsWithRetry({
					agentId: scopedAgent.agentId,
					sessionKey,
					messageIds: result.messageIds,
				});
				return c.json({ wake: false, reason: "timeout", retryAfterMs: 30_000 });
			}
			return c.json(result);
		} catch (error) {
			rethrowCoreIsolationError(error);
			logger.error("hooks", "Direct message wake failed", error instanceof Error ? error : new Error(String(error)));
			return c.json({ error: "Direct message wake failed", retryAfterMs: 30_000 }, 500);
		}
	});
}

function registerDirectMessageWakeRelease(app: Hono): void {
	app.post("/api/cross-agent/wake/release", async (c) => {
		const payload = await readOptionalJsonObject(c);
		if (payload === null) return c.json({ error: "invalid request body" }, 400);
		const sessionKey = parseOptionalString(payload.sessionKey);
		if (Array.isArray(payload.messageIds) && payload.messageIds.length > MAX_WAKE_RELEASE_IDS) {
			return c.json({ error: `messageIds accepts at most ${MAX_WAKE_RELEASE_IDS} ids` }, 400);
		}
		const messageIds = Array.isArray(payload.messageIds)
			? payload.messageIds.filter((id): id is string => typeof id === "string")
			: null;
		if (!sessionKey || messageIds === null || messageIds.length === 0) {
			return c.json({ error: "sessionKey and messageIds are required" }, 400);
		}
		const scopedAgent = resolveCrossAgentScope(c, parseOptionalString(payload.agentId), sessionKey);
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
		const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, { context: "sessionKey" });
		if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);
		try {
			if (await isAgentKnownFenced(scopedAgent.agentId)) return c.json({ error: "agent_write_fenced" }, 409);
			const released = await releaseDirectMessageWakes({ agentId: scopedAgent.agentId, sessionKey, messageIds });
			return c.json({ released });
		} catch (error) {
			logger.error(
				"hooks",
				"Direct message wake release failed",
				error instanceof Error ? error : new Error(String(error)),
			);
			return c.json({ error: "Direct message wake release failed" }, 500);
		}
	});
}

const MAX_STOP_REPLY_CHARS = 262_144;
export { __setStopAdmissionForTests } from "../hooks/stop-admission";

function registerStop(app: Hono): void {
	app.post(
		"/api/hooks/stop",
		(c, next) => withStopAdmission(c, next),
		(c, next) =>
			c.get("jsonBodyParsed")
				? next()
				: bodyLimit({ maxSize: 2 * 1_048_576, onError: (ctx) => ctx.json({ error: "payload too large" }, 413) })(
						c,
						next,
					),
		async (c) => {
			if (isInternalCall(c)) return c.json({ recorded: false });
			try {
				const body = await readOptionalJsonObject(c);
				if (body === null) return c.json({ error: "invalid request body" }, 400);
				const harness = parseOptionalString(body.harness);
				if (!harness) return c.json({ error: "harness is required" }, 400);
				const sessionKey = parseOptionalString(body.sessionKey) ?? parseOptionalString(body.sessionId);
				if (!sessionKey) return c.json({ error: "sessionKey is required" }, 400);
				if (body.lastAssistantMessage !== undefined && typeof body.lastAssistantMessage !== "string") {
					return c.json({ error: "lastAssistantMessage must be a string" }, 400);
				}
				const lastAssistantMessage = body.lastAssistantMessage ?? "";
				if (lastAssistantMessage.length > MAX_STOP_REPLY_CHARS) {
					return c.json({ error: `lastAssistantMessage exceeds ${MAX_STOP_REPLY_CHARS} characters` }, 413);
				}
				const runtimePath = resolveRuntimePath(c, { runtimePath: parseOptionalString(body.runtimePath) });
				const scope = resolveScopedAgentId(
					c,
					resolveAgentId({ agentId: parseOptionalString(body.agentId), sessionKey }),
					"default",
				);
				if (scope.error) return captureScopeDenial(c, scope.error);
				const agentId = scope.agentId;
				if (await isAgentWriteFenced(agentId)) return c.json({ error: "agent_write_fenced" }, 409);
				const project = await validateSessionControl(c, sessionKey, agentId, {
					context: "sessionKey",
					project: parseOptionalString(body.cwd),
				});
				if (!project.ok) return c.json({ error: project.error }, 403);
				const denied = await requirePermission("remember", authConfig)(c, () => Promise.resolve());
				if (denied) return denied;
				stampHarness(harness);
				const claimedBy = getSessionPath(sessionKey, agentId);
				if (claimedBy && claimedBy !== runtimePath) {
					return c.json({
						recorded: false,
						skipped: true,
						duplicateRuntimePath: true,
						claimedBy,
					} satisfies StopResponse);
				}
				if (getEndedSession(sessionKey, agentId)) {
					return c.json({ recorded: false, skipped: true, sessionEnded: true } satisfies StopResponse);
				}
				if (isSessionBypassed(sessionKey, agentId)) {
					return c.json({ recorded: false, bypassed: true } satisfies StopResponse);
				}

				const stopped = await handleStop({
					principal: c.get("principal"),
					author: c.get("author"),
					harness,
					sessionKey,
					agentId,
					cwd: project.project,
					lastAssistantMessage,
				});
				return c.json(stopped, stopped.captured === "pending" ? 202 : 200);
			} catch (e) {
				if (isDbOwnerUnavailable(e) && e.code === "STALE_EPOCH") return c.json({ error: e.message, code: e.code }, 503);
				if (isRetryableWritePressure(e)) {
					logger.warn("hooks", "Stop hook deferred by write pressure; caller should retry", {
						error: e instanceof Error ? e.message : String(e),
					});
					return captureUnavailableResponse(c, {
						error: "Write pressure; retry the stop hook",
						reason: transcriptCapturePressureReason(e),
						code: isDbOwnerUnavailable(e) ? String(e.code) : undefined,
					});
				}
				const refusal = hookRefusal(c, e);
				if (refusal) return refusal;
				logger.error("hooks", "Stop hook failed", e as Error);
				return c.json({ error: "Hook execution failed" }, 500);
			}
		},
	);
}

const SESSION_END_WAKE_GRACE_MS = 2_000;

function registerSessionEnd(app: Hono): void {
	app.post("/api/hooks/session-end", async (c) => {
		if (isInternalCall(c)) {
			return c.json({ memoriesSaved: 0 });
		}
		const requestStartedAt = performance.now();
		try {
			const body = (await jsonBody(c)()) as SessionEndRequest;

			if (!body.harness) {
				return c.json({ error: "harness is required" }, 400);
			}
			if (body.lastAssistantMessage !== undefined && typeof body.lastAssistantMessage !== "string") {
				return c.json({ error: "lastAssistantMessage must be a string" }, 400);
			}
			const capturedAt = parseIsoTimestamp(body.capturedAt, "capturedAt");
			if (capturedAt.error) return c.json({ error: capturedAt.error }, 400);
			body.capturedAt = capturedAt.value;

			const runtimePath = resolveRuntimePath(c, body);
			if (runtimePath) body.runtimePath = runtimePath;

			stampHarness(body.harness);

			const sessionKey = body.sessionKey || body.sessionId;
			const endScope = resolveCrossAgentScope(c, parseOptionalString(body.agentId), sessionKey);
			if (endScope.error) return c.json({ error: endScope.error }, 403);
			const agentId = endScope.agentId;
			body.agentId = agentId;
			const resolvedUpload = await resolveHookTranscriptUpload(c, body, agentId, sessionKey);
			const project = await validateSessionControl(c, sessionKey, agentId, {
				context: "sessionKey",
				project: parseOptionalString(body.cwd),
			});
			if (!project.ok) return c.json({ error: project.error }, 403);
			body.cwd = project.project;

			const upload = resolvedUpload?.kind === "upload" ? resolvedUpload : undefined;
			const cachedUploadResult = resolvedUpload ? hookUploadResult(resolvedUpload) : null;
			if (cachedUploadResult) return c.json(cachedUploadResult);
			const conflict = upload ? null : skipConflictingSessionEnd(sessionKey, runtimePath, agentId);
			if (conflict) return c.json(conflict);
			const transcriptPath = parseOptionalString(body.transcriptPath);
			const duplicate = upload
				? null
				: claimAutomaticSessionOrSkip(sessionKey, runtimePath, agentId, body.harness, "session-end", {
						memoriesSaved: 0,
					});
			if (duplicate && !upload) return c.json(duplicate);

			if (sessionKey)
				await checkTranscriptLifecycle({ agentId, sessionKey: normalizeSessionKey(sessionKey), action: "status" });
			if (sessionKey && isSessionBypassed(sessionKey, agentId)) {
				await checkTranscriptLifecycle({ agentId, sessionKey: normalizeSessionKey(sessionKey), action: "end" });
				markSessionEnded(sessionKey, runtimePath, agentId);
				removeAgentPresence(sessionKey, agentId);
				return c.json({ memoriesSaved: 0, bypassed: true });
			}

			try {
				const result = await handleSessionEnd(
					{ ...body, principal: c.get("principal"), author: c.get("author") },
					workspaceRoots(),
					upload,
				);
				if (upload?.boundary === "turn") return c.json(result);
				const boundary = normalizeSessionBoundaryReason(body.reason);
				if (transcriptPath && !upload && (!result.queued || boundary === null || boundary === "clear"))
					scheduleTranscriptSkillScan({
						transcriptPath,
						harness: body.harness,
						agentId,
						agentsDir: workspaceRoots(),
						expectedSessionId: sessionKey,
						signal: bindAbort.signal,
					});
				const wakeSince = requestStartedAt - SESSION_END_WAKE_GRACE_MS;
				const woken = (): boolean =>
					sessionKey !== undefined &&
					(body.harness === "codex"
						? consumeSessionEndWake(agentId, sessionKey)
						: wasWokenSince(agentId, sessionKey, wakeSince));
				if (sessionKey && !woken()) {
					await checkTranscriptLifecycle({ agentId, sessionKey: normalizeSessionKey(sessionKey), action: "end" });
					if (!woken()) {
						markSessionEnded(sessionKey, runtimePath, agentId);
						removeAgentPresence(sessionKey, agentId);
					}
				}
				return c.json(result);
			} catch (e) {
				if (sessionKey && upload?.boundary !== "turn") {
					releaseSession(sessionKey, agentId);
					removeAgentPresence(sessionKey, agentId);
				}
				throw e;
			}
		} catch (e) {
			if (isDbOwnerUnavailable(e) && e.code === "STALE_EPOCH") return c.json({ error: e.message, code: e.code }, 503);
			if (isRetryableWritePressure(e)) {
				logger.warn("hooks", "Session end deferred by write pressure; caller should retry", {
					error: e instanceof Error ? e.message : String(e),
				});
				return captureUnavailableResponse(c, {
					error: "Write pressure; retry the session end",
					reason: transcriptCapturePressureReason(e),
					code: isDbOwnerUnavailable(e) ? String(e.code) : undefined,
				});
			}
			if (isAgentWriteFenceError(e)) return c.json({ error: "agent_write_fenced" }, 409);
			if (isHookUploadCallerError(e)) return hookUploadErrorResponse(c, e);
			if (e instanceof RangeError || e instanceof HookUploadBadRequest) return c.json({ error: e.message }, 400);
			const refusal = hookRefusal(c, e);
			if (refusal) return refusal;
			logger.error("hooks", "Session end hook failed", e as Error);
			return c.json({ error: "Hook execution failed" }, 500);
		}
	});

	app.get("/api/hooks/transcript-capture/:jobId", async (c) => {
		const denied = await requirePermission("remember", authConfig)(c, () => Promise.resolve());
		if (denied) return denied;
		const requestedAgentId = resolveAgentId({ agentId: parseOptionalString(c.req.query("agentId")) });
		const scopedAgent = resolveScopedAgentId(c, requestedAgentId);
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
		const jobId = c.req.param("jobId").trim();
		if (!jobId) return c.json({ error: "jobId is required" }, 400);
		const [job, scope] = await Promise.all([
			getTranscriptCaptureJobStatus(getDbAccessor(), scopedAgent.agentId, jobId),
			readTranscriptCaptureJobScopeAsync(getDbAccessor(), scopedAgent.agentId, jobId),
		]);
		const readable = scope
			? await authorizeSessionRead(c, scope.sessionKey, scopedAgent.agentId, scope.project)
			: false;
		if (!job || !readable) return c.json({ error: "Transcript capture job not found" }, 404);
		return c.json(job);
	});
}
function registerCaptureRetry(app: Hono): void {
	const sessionKey = z.string().refine((value) => value.trim().length > 0);
	const text = sessionKey.max(4096);
	const payload = z
		.object({
			agentId: text,
			project: text.nullable().optional(),
			sessionKey: sessionKey.nullable().optional(),
			compartmentId: z.number().int().positive().nullable().optional(),
			expectedReason: z.string().max(65536),
		})
		.strict();
	app.post("/api/hooks/transcript-capture/:jobId/retry-dead", bodyLimit({ maxSize: 400_000 }), async (c) => {
		const denied = await requirePermission("admin", authConfig)(c, () => Promise.resolve());
		if (denied) return denied;
		const principal = c.get("principal");
		if (!principal) return c.json({ error: "Principal required" }, 403);
		try {
			const jobId = text.safeParse(c.req.param("jobId"));
			const body = payload.safeParse(await jsonBody(c)<unknown>());
			if (!jobId.success || !body.success) return c.json({ error: "Invalid capture retry request" }, 400);
			const { agentId, project, sessionKey, compartmentId, expectedReason } = body.data;
			const result = await retryDeadCaptureJob(
				getDbAccessor(),
				isolationPrincipal(principal),
				{ agentId, project: project ?? null, sessionKey: sessionKey ?? null, compartmentId: compartmentId ?? null },
				{ jobId: jobId.data, expectedReason },
			);
			return c.json(result);
		} catch (error) {
			if (error instanceof JsonBodyError) return c.json({ error: error.reason }, error.status);
			if (isDbOwnerUnavailable(error)) return c.json({ error: "Capture retry unavailable", code: error.code }, 503);
			if (!(error instanceof DbOwnerError)) throw error;
			const code = String(error.code);
			if (code === "not_found") return c.json({ error: "Capture job not found in this scope", code }, 404);
			if (code === "AUTHORITY_CHANGED") return c.json({ error: "Capture retry precondition changed", code }, 409);
			if (code === "INVALID_REQUEST") return c.json({ error: "Invalid capture retry request", code }, 400);
			if (
				[
					"permission",
					"agent_not_permitted",
					"agent_binding_conflict",
					"project_not_permitted",
					"compartment_mismatch",
					"classified_destination",
					"principal_required",
				].includes(code)
			) {
				return c.json({ error: "Capture retry not permitted", code }, 403);
			}
			throw error;
		}
	});
}

function registerSkillInvocation(app: Hono): void {
	app.post("/api/hooks/skill-invocation", async (c) => {
		if (isInternalCall(c)) {
			return c.json({ recorded: false });
		}
		try {
			const body = toRecord(await jsonBody(c)()) ?? {};
			const harness = parseOptionalString(body.harness);
			const skillName = parseOptionalString(body.skillName ?? body.skill);
			if (!harness) return c.json({ error: "harness is required" }, 400);
			if (!skillName) return c.json({ error: "skillName is required" }, 400);

			stampHarness(harness);

			const createdAt = parseIsoTimestamp(body.createdAt);
			if (createdAt.error) return c.json({ error: createdAt.error }, 400);
			const sessionKey = parseOptionalString(body.sessionKey ?? body.sessionId);
			const runtimePath = resolveRuntimePath(c, { runtimePath: parseOptionalString(body.runtimePath) });
			const requestedAgentId = resolveAgentId({ agentId: parseOptionalString(body.agentId), sessionKey });
			const denied = await requirePermission("remember", authConfig)(c, () => Promise.resolve());
			if (denied) return denied;
			const scopedAgent = resolveScopedAgentId(c, requestedAgentId);
			if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
			const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, {
				context: "sessionKey",
				project: parseOptionalString(body.cwd),
			});
			if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);
			const conflict = checkSessionClaim(c, sessionKey, runtimePath, scopedAgent.agentId);
			if (conflict) return conflict;

			const rawLatencyMs = body.latencyMs;
			const latencyMs =
				rawLatencyMs === undefined || rawLatencyMs === null ? 0 : parseOptionalNonNegativeInt(rawLatencyMs);
			if (latencyMs === undefined) {
				return c.json({ error: "latencyMs must be a non-negative integer" }, 400);
			}

			if (parseOptionalString(body.origin) === "scan")
				return c.json({ error: "origin scan is reserved for transcript scans" }, 400);

			const outcome = await reportSkillInvocation({
				skillName,
				agentId: scopedAgent.agentId,
				source: "agent",
				latencyMs,
				success: parseOptionalBoolean(body.success) ?? true,
				errorText: parseOptionalString(body.errorText),
				harness,
				sessionId: sessionKey,
				toolUseId: parseOptionalString(body.toolUseId),
				cwd: parseOptionalString(body.cwd),
				origin: parseOptionalString(body.origin),
				args: parseOptionalString(body.args),
				createdAt: createdAt.value,
			});
			if (outcome === "agent-unavailable")
				return c.json({ error: "Agent is missing or archived", code: "AGENT_UNAVAILABLE" }, 409);
			return c.json({ recorded: true });
		} catch (e) {
			const refusal = hookRefusal(c, e);
			if (refusal) return refusal;
			logger.error("hooks", "Skill invocation hook failed", e as Error);
			return c.json({ error: "Hook execution failed" }, 500);
		}
	});
}
class HookUploadBadRequest extends Error {}

async function resolveHookTranscriptUpload(
	c: Context,
	body: { readonly harness: string; readonly transcriptUpload?: unknown },
	agentId: string,
	sessionKey: string | undefined,
): Promise<HookUploadEndState | undefined> {
	const ref = body.transcriptUpload;
	if (ref === undefined) return undefined;
	if (
		typeof ref !== "object" ||
		ref === null ||
		!("uploadId" in ref) ||
		typeof ref.uploadId !== "string" ||
		["transcript", "transcriptPath", "transcript_path"].some((key) => Reflect.get(body, key) !== undefined)
	)
		throw new HookUploadBadRequest("Provide transcriptUpload instead of transcript or transcriptPath");
	const upload = await getHookUploadForSessionEnd(c.get("principal"), ref.uploadId);
	if (upload.agent_id !== agentId || upload.harness !== body.harness || upload.session_key !== sessionKey)
		throw new HookUploadMissing();
	return upload;
}
function registerCheckpointExtract(app: Hono): void {
	app.post("/api/hooks/session-checkpoint-extract", async (c) => {
		if (isInternalCall(c)) {
			return c.json({ skipped: true });
		}
		try {
			const body = (await jsonBody(c)()) as CheckpointExtractRequest;

			if (!body.harness || !body.sessionKey) {
				return c.json({ error: "harness and sessionKey are required" }, 400);
			}

			const runtimePath = resolveRuntimePath(c, body);
			if (runtimePath) body.runtimePath = runtimePath;
			const scopedAgent = resolveScopedAgentId(
				c,
				resolveAgentId({ agentId: parseOptionalString(body.agentId), sessionKey: body.sessionKey }),
			);
			if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
			const agentId = scopedAgent.agentId;
			body.agentId = agentId;
			const checkpointBinding = await validateSessionControl(c, body.sessionKey, agentId, {
				context: "sessionKey",
				project: parseOptionalString(body.project),
			});
			if (!checkpointBinding.ok) return c.json({ error: checkpointBinding.error }, 403);
			body.project = checkpointBinding.project;
			const upload = await resolveHookTranscriptUpload(c, body, agentId, body.sessionKey);

			const duplicate = claimAutomaticSessionOrSkip(
				body.sessionKey,
				runtimePath,
				agentId,
				body.harness,
				"session-checkpoint-extract",
				{
					skipped: true,
				},
			);
			if (duplicate) return c.json(duplicate);

			stampHarness(body.harness);

			if (isSessionBypassed(body.sessionKey, agentId)) {
				return c.json({ skipped: true });
			}

			renewSession(body.sessionKey, agentId);

			const result = await handleCheckpointExtract({ ...body, author: c.get("author") }, workspaceRoots(), upload);
			return c.json(result);
		} catch (e) {
			if (isHookUploadCallerError(e)) return hookUploadErrorResponse(c, e);
			if (e instanceof HookUploadBadRequest) return c.json({ error: e.message }, 400);
			const refusal = hookRefusal(c, e);
			if (refusal) return refusal;
			logger.error("hooks", "Checkpoint extract hook failed", e as Error);
			return c.json({ error: "Hook execution failed" }, 500);
		}
	});
}
function registerRemember(app: Hono): void {
	app.post("/api/hooks/remember", async (c) => {
		if (isInternalCall(c)) {
			return c.json({ success: true, memories: [] });
		}
		try {
			const body = (await jsonBody(c)()) as RememberRequest;

			if (!body.harness || !body.content) {
				return c.json({ error: "harness and content are required" }, 400);
			}

			const runtimePath = resolveRuntimePath(c, body);
			if (runtimePath) body.runtimePath = runtimePath;

			const sessionKey = parseOptionalString(c.req.header("x-signet-session-key")) ?? body.sessionKey;
			const scopedAgent = resolveScopedAgentId(c, parseOptionalString(body.agentId));
			if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
			if (await isAgentKnownFenced(scopedAgent.agentId)) return c.json({ error: "agent_write_fenced" }, 409);
			body.agentId = scopedAgent.agentId;
			const requestedProject = parseOptionalString(body.project);
			for (const key of new Set([sessionKey, body.sessionKey])) {
				const binding = await validateSessionControl(c, key, scopedAgent.agentId, {
					context: "sessionKey",
					project: requestedProject,
				});
				if (!binding.ok) return c.json({ error: binding.error }, 403);
				if (requestedProject !== undefined) body.project = binding.project;
			}
			const conflict = checkSessionClaim(c, sessionKey, runtimePath, scopedAgent.agentId);
			if (conflict) return conflict;

			if (checkBypass(body)) {
				return c.json({ success: true, memories: [], bypassed: true });
			}

			const headers = new Headers(c.req.raw.headers);
			headers.set("content-type", "application/json");
			const payload = JSON.stringify(body);
			headers.set("content-length", String(new TextEncoder().encode(payload).byteLength));
			if (sessionKey) headers.set("x-signet-session-key", sessionKey);
			const target = new URL(c.req.url);
			target.pathname = "/api/memory/remember";
			return app.request(
				target.toString(),
				{ method: "POST", headers, body: payload, signal: c.req.raw.signal },
				c.env,
			);
		} catch (e) {
			logger.error("hooks", "Remember hook failed", e as Error);
			return c.json({ error: "Hook execution failed" }, 500);
		}
	});
}
function registerRecall(app: Hono): void {
	app.post("/api/hooks/recall", async (c) => {
		if (isInternalCall(c)) {
			return c.json(emptyHookRecallResponse("", { internal: true }));
		}
		let recallAttempted = false;
		const recallSurface = "tool_call" as const;
		return recordHookRecallOperation(async () => {
			try {
				const body = (await jsonBody(c)()) as RecallRequest;

				if (!body.harness || !body.query) {
					return c.json({ error: "harness and query are required" }, 400);
				}
				const aggregateBudgetInput = readAggregateRecallBudgetInput(body);
				const aggregateBudget = parseAggregateRecallBudget(aggregateBudgetInput);
				if (aggregateBudgetInput !== undefined && aggregateBudget === null) {
					return c.json({ error: "Invalid aggregateBudget. Expected one of: small, medium, large." }, 400);
				}
				const temporalTimeError = validateTemporalTimeOptions(body.time);
				if (temporalTimeError) return c.json({ error: temporalTimeError }, 400);

				const runtimePath = resolveRuntimePath(c, body);
				if (runtimePath) body.runtimePath = runtimePath;

				const scopedRecall = resolveScopedAgentId(
					c,
					resolveAgentId({ agentId: body.agentId ?? c.req.header("x-signet-agent-id"), sessionKey: body.sessionKey }),
				);
				if (scopedRecall.error) return c.json({ error: scopedRecall.error }, 403);
				const agentId = scopedRecall.agentId;
				const recallBinding = await validateSessionControl(c, body.sessionKey, agentId, {
					context: "sessionKey",
					project: parseOptionalString(body.project),
				});
				if (!recallBinding.ok) return c.json({ error: recallBinding.error }, 403);
				if (body.project !== undefined) body.project = recallBinding.project;
				const conflict = checkSessionClaim(c, body.sessionKey, runtimePath, agentId);
				if (conflict) return conflict;

				if (checkBypass(body)) {
					c.header("x-signet-operation-skipped", "1");
					return c.json(emptyHookRecallResponse(body.query, { bypassed: true }));
				}

				const aggregateSaveRequested =
					body.aggregate === true && body.saveAggregate !== false && body.save_aggregate !== false;
				if (aggregateSaveRequested) {
					const denied = await requirePermission("remember", authConfig)(c, () => Promise.resolve());
					if (denied) return denied;
				}

				if (aggregateSaveRequested) {
					const aggAuth = c.get("auth");
					if (aggAuth?.claims && aggAuth.claims.role !== "admin") {
						const tokenProject = aggAuth.claims.scope?.project;
						if (tokenProject && (!body.project || body.project !== tokenProject)) {
							return c.json({ error: `scope restricted to project '${tokenProject}'` }, 403);
						}
						const scopeDecision = checkScope(
							aggAuth.claims,
							{ agent: agentId, project: body.project ?? undefined },
							authConfig.mode,
						);
						if (!scopeDecision.allowed) {
							return c.json({ error: scopeDecision.reason ?? "scope violation" }, 403);
						}
					}
				}

				const readScope = await resolveHookReadScope(c, agentId);
				const cfg = loadMemoryConfig(AGENTS_DIR);
				const recallSurface = "tool_call" as const;
				if (body.aggregate === true && authConfig.mode !== "local") {
					const actor = c.get("auth")?.claims?.sub ?? "anonymous";
					const check = authRecallLlmLimiter.check(actor);
					if (!check.allowed) {
						c.header("Retry-After", String(Math.ceil((check.resetAt - Date.now()) / 1000)));
						return c.json({ error: "rate limit exceeded", retryAfter: check.resetAt }, 429);
					}
					authRecallLlmLimiter.record(actor);
				}
				const requestedProject = parseOptionalString(body.project);
				const scopedP = resolveScopedProject(c, requestedProject);
				if (scopedP.error) return c.json({ error: scopedP.error }, 403);
				const aggregateWrite = aggregateSaveRequested
					? resolveWriteProject(c, requestedProject ?? recallBinding.project)
					: null;
				if (aggregateWrite?.error !== undefined) return c.json({ error: aggregateWrite.error }, 403);
				recordRecallAttempt(recallSurface);
				recallAttempted = true;
				const project = scopedP.project ?? requestedProject;
				const params: RecallParams = {
					query: body.query,
					keywordQuery: body.keywordQuery,
					limit: body.limit,
					project,
					aggregate: body.aggregate,
					aggregateBudget: aggregateBudget ?? undefined,
					aggregate_budget: aggregateBudget ?? undefined,
					saveAggregate: body.saveAggregate ?? body.save_aggregate,
					save_aggregate: body.save_aggregate ?? body.saveAggregate,
					type: body.type,
					tags: body.tags,
					who: body.who,
					since: body.since,
					until: body.until,
					time: body.time as RecallParams["time"],
					expand: body.expand,
					agentId,
					readScope,
					sessionKey: recallSessionKey({ harness: body.harness, sessionKey: body.sessionKey }) ?? undefined,
					includeRecalled: body.includeRecalled === true,
					recallSurface: "api.hooks.recall",
					recallMode: "hook",
					telemetrySurface: recallSurface,
				};
				let embeddingDegraded = false;
				let embeddingCause: PipelineCauseFamily | undefined;
				const embedFn = async (text: string, embeddingConfig: EmbeddingConfig, role?: EmbeddingRole) => {
					const embedding = await recallAttributedEmbedFn(fetchEmbedding, agentId, (causeFamily) => {
						embeddingDegraded = true;
						embeddingCause = preferHookRecallCause(embeddingCause, causeFamily);
					})(text, embeddingConfig, role);
					if (embedding === null && embeddingConfig.provider !== "none") embeddingDegraded = true;
					return embedding;
				};
				const result =
					body.aggregate === true
						? await aggregateRecall(params, cfg, {
								author: c.get("author"),
								writeProject: aggregateWrite?.project ?? null,
								router: getInferenceRouterOrNull(),
								embedFn,
							})
						: await hybridRecall(params, cfg, embedFn);
				reportReadResult(c, agentId, result.results.length);
				if (result.meta.partial === true || result.aggregate?.partial === true || embeddingDegraded) {
					c.header("x-signet-operation-degraded", "1");
					if (result.meta.partial === true) {
						embeddingCause = preferHookRecallCause(embeddingCause, "fts_index_incomplete");
					}
					if (result.aggregate?.stoppedReason === "router_unavailable") {
						embeddingCause = preferHookRecallCause(embeddingCause, "provider_unavailable");
					}
					if (result.aggregate?.stoppedReason === "synthesis_failed") {
						embeddingCause = preferHookRecallCause(embeddingCause, "internal_error");
					}
					if (embeddingCause) c.header("x-signet-operation-cause", embeddingCause);
				}
				recordRecallOutcome({
					surface: recallSurface,
					resultCount: result.results.length,
					truncated: result.results.length >= effectiveRecallLimit(params.limit),
					delivery: "returned",
				});
				return c.json(withHookRecallCompat(publicRecallResponse(result)));
			} catch (e) {
				if (recallAttempted) recordRecallOutcome({ surface: recallSurface, error: true, delivery: "not_delivered" });
				rethrowCoreIsolationError(e);
				logger.error("hooks", "Recall hook failed", e as Error);
				c.header("x-signet-operation-cause", normalizePipelineCause(e));
				return readPendingResponse(e, c) ?? c.json({ error: "Hook execution failed" }, 500);
			}
		});
	});
}
function registerPreCompaction(app: Hono): void {
	app.post("/api/hooks/pre-compaction", async (c) => {
		try {
			const rawBody = toRecord(await jsonBody(c)()) ?? {};
			const transcriptPath =
				parseOptionalString(rawBody.transcriptPath) ?? parseOptionalString(rawBody.transcript_path);
			const body = rawBody as unknown as PreCompactionRequest;

			if (!body.harness) {
				return c.json({ error: "harness is required" }, 400);
			}

			const runtimePath = resolveRuntimePath(c, body);
			if (runtimePath) body.runtimePath = runtimePath;

			const scopedAgent = resolveScopedAgentId(
				c,
				resolveAgentId({ agentId: parseOptionalString(body.agentId), sessionKey: body.sessionKey }),
			);
			if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
			const agentId = scopedAgent.agentId;
			const sessionError = await validateSessionControl(c, body.sessionKey, agentId, {
				context: "sessionKey",
				project: parseOptionalString(rawBody.project),
			});
			if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);
			body.project = sessionError.project;
			body.agentId = agentId;
			const upload = await resolveHookTranscriptUpload(c, body, agentId, body.sessionKey);
			const duplicate = claimAutomaticSessionOrSkip(
				body.sessionKey,
				runtimePath,
				agentId,
				body.harness,
				"pre-compaction",
				{
					guidelines: "",
					instructions: "",
					summaryPrompt: "",
				},
			);
			if (duplicate) return c.json(duplicate);

			if (checkBypass(body)) {
				return c.json({ instructions: "", bypassed: true });
			}

			const transcript = typeof rawBody.transcript === "string" ? rawBody.transcript : "";
			if (authConfig.mode === "local" && !upload && (transcriptPath || transcript))
				await ensureAgentRegistered(agentId);
			const result = await handlePreCompaction(
				{ ...body, author: c.get("author") },
				await resolveHookReadScope(c, agentId, { useDefaultReadAgent: true }),
				workspaceRoots(),
				upload,
			);
			if (!upload && (transcriptPath || (transcript && body.sessionKey)))
				scheduleTranscriptSkillScan({
					...(transcriptPath
						? { transcriptPath, agentsDir: workspaceRoots() }
						: { raw: transcript, size: Buffer.byteLength(transcript), source: "inline:pre-compaction" }),
					harness: body.harness,
					agentId,
					expectedSessionId: body.sessionKey,
					signal: bindAbort.signal,
				});
			return c.json(result);
		} catch (e) {
			rethrowCoreIsolationError(e);
			if (isHookUploadCallerError(e)) return hookUploadErrorResponse(c, e);
			if (e instanceof HookUploadBadRequest) return c.json({ error: e.message }, 400);
			logger.error("hooks", "Pre-compaction hook failed", e as Error);
			return c.json({ error: "Hook execution failed" }, 500);
		}
	});
}
function registerCompactionComplete(app: Hono): void {
	app.post("/api/hooks/compaction-complete", async (c) => {
		try {
			const body = (await jsonBody(c)()) as {
				harness: string;
				summary: string;
				sessionKey?: string;
				project?: string;
				cwd?: string;
				agentId?: string;
				runtimePath?: string;
				capturedAt?: string;
			};

			if (!body.harness || !body.summary) {
				return c.json({ error: "harness and summary are required" }, 400);
			}
			if (body.sessionKey != null && typeof body.sessionKey !== "string") {
				return c.json({ error: "sessionKey must be a string" }, 400);
			}
			const capturedAt = parseOptionalString(body.capturedAt);
			if (body.capturedAt !== undefined && (capturedAt === undefined || Number.isNaN(Date.parse(capturedAt)))) {
				return c.json({ error: "capturedAt must be an ISO timestamp" }, 400);
			}
			const summary = normalizeMarkdownBody(body.summary);

			const runtimePath = resolveRuntimePath(c, body);
			const scopedAgent = resolveScopedAgentId(
				c,
				resolveAgentId({ agentId: parseOptionalString(body.agentId), sessionKey: body.sessionKey }),
			);
			if (scopedAgent.error) {
				return c.json({ error: scopedAgent.error }, 403);
			}
			const agentId = scopedAgent.agentId;
			const compactionBinding = await validateSessionControl(c, body.sessionKey, agentId, {
				context: "sessionKey",
				project: parseOptionalString(body.project),
			});
			if (!compactionBinding.ok) return c.json({ error: compactionBinding.error }, 403);
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "Principal required" }, 403);
			const owner = await getDbOwnerForAccessor(getDbAccessor());
			if (await isAgentWriteFenced(agentId)) return c.json({ error: "agent_write_fenced" }, 409);
			const sessionRef = { sessionKey: body.sessionKey ?? "", agentId };
			const stored = (await readStoredSessionScopesAsync([sessionRef])).get(storedSessionScopeKey(sessionRef));
			const duplicate = claimAutomaticSessionOrSkip(
				body.sessionKey,
				runtimePath,
				agentId,
				body.harness,
				"compaction-complete",
				{
					success: true,
				},
			);
			if (duplicate) return c.json(duplicate);

			if (checkBypass(body)) {
				return c.json({ success: true, bypassed: true });
			}

			if (!existsSync(getCurrentMemoryDbPath())) {
				return c.json({ error: "Memory database not found" }, 500);
			}

			const now = new Date().toISOString();
			const cwd = parseOptionalString(body.cwd);
			const assignedProject = resolveWriteProject(c, stored?.project ?? compactionBinding.project);
			const unassigned = assignedProject.error === undefined && assignedProject.project.value === null;
			const live = body.sessionKey ? getAgentPresenceForSessionAgent(body.sessionKey, agentId) : null;
			const fallback = live?.project ?? (cwd && posix.normalize(cwd));
			const scopedProject =
				unassigned && fallback && !isTempProject(`${fallback}/`) ? resolveWriteProject(c, fallback) : assignedProject;
			if (scopedProject.error !== undefined) {
				return c.json({ error: scopedProject.error }, 403);
			}
			const project = scopedProject.project.value;

			const sessionId = body.sessionKey ?? `compaction:${now}`;
			const noise = isNoiseSession({
				project,
				sessionKey: body.sessionKey ?? null,
				sessionId,
				harness: body.harness,
			});
			const summaryId = noise ? null : crypto.randomUUID();
			if (summaryId) {
				const deadlineMs = 5_000;
				const operation = "memory.commitCompaction";
				const admitted = await owner.submit<boolean>(
					{
						kind: "domain",
						ownerKind: "session_compaction_summary",
						command: {
							op: operation,
							payload: {
								requestId: summaryId,
								now,
								deadlineMs,
								actor: { kind: "principal", principal: isolationPrincipal(principal) },
								target: {
									kind: "agent",
									scope: { agentId, sessionKey: body.sessionKey ?? null, project, compartmentId: null },
								},
								input: { input: { author: c.get("author"), harness: body.harness, summary, summaryId, capturedAt } },
							},
						},
					},
					{ lane: "write", operation, deadlineMs },
				).result;
				if (!admitted)
					return respondOutcome(
						c,
						{ status: "skipped", reason: "session transcript admission refused the summary" },
						{ success: false, saved: false },
					);

				try {
					await writeCompactionArtifact({
						author: c.get("author"),
						agentId,
						sessionId,
						sessionKey: body.sessionKey ?? null,
						project,
						harness: body.harness,
						capturedAt: capturedAt ?? now,
						startedAt: null,
						endedAt: null,
						summary,
					});
				} catch (err) {
					logger.warn("hooks", "Compaction artifact write failed (non-fatal)", {
						error: err instanceof Error ? err.message : String(err),
						sessionKey: body.sessionKey,
					});
				}
			}

			logger.info("hooks", noise ? "Compaction summary skipped (noise session)" : "Compaction summary saved", {
				harness: body.harness,
				memoryId: summaryId ?? "skipped-temp-session",
			});

			const epoch = await advanceRecallContextEpochAsync({
				sessionKey: recallSessionKey({ harness: body.harness, sessionKey: body.sessionKey }),
				agentId,
				principal: isolationPrincipal(principal),
				reason: "compaction-complete",
				sourceRef: summaryId ?? body.sessionKey ?? undefined,
			});
			resetSessionStartDedupe({
				harness: body.harness,
				agentId,
				project: project ?? undefined,
				cwd: cwd ?? undefined,
				sessionKey: body.sessionKey,
			});

			return c.json({
				success: true,
				memoryId: summaryId,
				contextEpoch: epoch.contextEpoch,
				dedupeDegraded: epoch.failedOpen === true,
			});
		} catch (e) {
			if (e instanceof DbOwnerError && e.code === "INVALID_REQUEST") {
				return c.json({ error: "Invalid compaction request", code: e.code }, 400);
			}
			const refusal = hookRefusal(c, e);
			if (refusal) return refusal;
			logger.error("hooks", "Compaction complete failed", e as Error);
			return c.json({ error: "Failed to save summary" }, 500);
		}
	});
}

const AGENT_MESSAGE_TYPES: readonly AgentMessageType[] = ["assist_request", "decision_update", "info", "question"];
const MAX_CROSS_AGENT_MESSAGE_CHARS = 65_536;

function parseAgentMessageType(value: string | undefined): AgentMessageType | undefined {
	if (!value) return undefined;
	for (const type of AGENT_MESSAGE_TYPES) {
		if (type === value) return type;
	}
	return undefined;
}

function resolveCrossAgentScope(
	c: Context,
	agentId: string | undefined,
	sessionKey: string | undefined,
): { agentId: string; error?: string } {
	return resolveScopedAgentId(c, requestedAgentId({ agentId, sessionKey }), resolveDaemonAgentId());
}

function registerCrossAgentPresence(app: Hono): void {
	app.get("/api/cross-agent/presence", async (c) => {
		const includeSelf = parseOptionalBoolean(c.req.query("include_self")) ?? false;
		const limit = parseOptionalInt(c.req.query("limit")) ?? 50;
		const requestedAgent = parseOptionalString(c.req.query("agent_id"));
		const sessionKey = parseOptionalString(c.req.query("session_key"));
		const project = parseOptionalString(c.req.query("project"));
		const scopeAll = c.req.query("scope");
		if (scopeAll !== undefined && scopeAll !== "all") {
			return c.json({ error: "scope must be 'all' when provided" }, 400);
		}
		const scopedAgent = resolveCrossAgentScope(c, requestedAgent, sessionKey);
		if (scopedAgent.error) {
			return c.json({ error: scopedAgent.error }, 403);
		}
		const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, {
			context: "session_key",
			requireExisting: true,
		});
		if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);
		const operator = scopeAll === "all";
		if (operator && shouldEnforceAuthScope(c) && c.get("auth")?.claims?.role !== "admin") {
			return c.json({ error: "scope=all requires local mode or an admin token" }, 403);
		}

		try {
			const allowedAgentIds = operator ? null : await resolvePresenceAudience(scopedAgent.agentId);
			const sessions = (
				await readableSessionPresence(
					c,
					listAgentPresence({
						agentId: scopedAgent.agentId,
						sessionKey,
						project,
						includeSelf,
						limit: Number.MAX_SAFE_INTEGER,
						allowedAgentIds,
					}),
				)
			).slice(0, limit);
			return c.json({ sessions, count: sessions.length });
		} catch (error) {
			logger.error("hooks", "Presence listing failed", error instanceof Error ? error : new Error(String(error)));
			return c.json({ error: "Failed to list presence" }, 500);
		}
	});

	app.post("/api/cross-agent/presence", async (c) => {
		const payload = await readOptionalJsonObject(c);
		if (payload === null) {
			return c.json({ error: "invalid request body" }, 400);
		}

		const parsedContext = parsePresenceContext(payload.context);
		if (!parsedContext.ok) {
			return c.json({ error: parsedContext.error }, 400);
		}

		const sessionKey = parseOptionalString(payload.sessionKey);
		const scopedAgent = resolveCrossAgentScope(c, parseOptionalString(payload.agentId), sessionKey);
		if (scopedAgent.error) {
			return c.json({ error: scopedAgent.error }, 403);
		}
		const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, {
			context: "sessionKey",
			project: parseOptionalString(payload.project),
		});
		if (!sessionError.ok) {
			return c.json({ error: sessionError.error }, 403);
		}

		const owned = sessionKey ? getAgentPresenceForSessionAgent(sessionKey, scopedAgent.agentId) : null;
		const harness = parseOptionalString(payload.harness) ?? owned?.harness;
		if (!harness) {
			return c.json({ error: "harness is required" }, 400);
		}

		const runtimePathRaw = parseOptionalString(payload.runtimePath);
		const runtimePath =
			runtimePathRaw === "plugin" || runtimePathRaw === "legacy" ? runtimePathRaw : owned?.runtimePath;

		const project = sessionError.project ?? owned?.project;
		if (await isAgentKnownFenced(scopedAgent.agentId)) return c.json({ error: "agent_write_fenced" }, 409);
		const presence = upsertAgentPresence({
			sessionKey,
			agentId: scopedAgent.agentId,
			harness,
			project,
			runtimePath,
			provider: parseOptionalString(payload.provider) ?? owned?.provider ?? harness,
			context: parsedContext.patch,
			contextDefaults: owned ? undefined : hookContextDefaults(project),
		});

		return c.json({ presence });
	});

	app.get("/api/cross-agent/sessions/:sessionKey/context", async (c) => {
		const targetSessionKey = parseOptionalString(c.req.param("sessionKey"));
		if (!targetSessionKey) return c.json({ error: "session key is required" }, 400);

		const limitRaw = c.req.query("max_messages");
		let maxMessages = INSPECT_DEFAULT_MESSAGES;
		if (limitRaw !== undefined) {
			const parsed = parseOptionalInt(limitRaw);
			if (parsed === undefined || parsed < 1 || parsed > INSPECT_MAX_MESSAGES) {
				return c.json({ error: `max_messages must be between 1 and ${INSPECT_MAX_MESSAGES}` }, 400);
			}
			maxMessages = parsed;
		}

		const scopeAll = c.req.query("scope");
		if (scopeAll !== undefined && scopeAll !== "all") {
			return c.json({ error: "scope must be 'all' when provided" }, 400);
		}
		const callerSessionKey = parseOptionalString(c.req.query("caller_session_key"));
		const scopedAgent = resolveCrossAgentScope(c, parseOptionalString(c.req.query("agent_id")), callerSessionKey);
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
		const callerError = await validateSessionControl(c, callerSessionKey, scopedAgent.agentId, {
			context: "caller_session_key",
			requireExisting: true,
		});
		if (!callerError.ok) return c.json({ error: callerError.error }, 403);

		const operator = scopeAll === "all";
		if (operator && shouldEnforceAuthScope(c) && c.get("auth")?.claims?.role !== "admin") {
			return c.json({ error: "scope=all requires local mode or an admin token" }, 403);
		}

		const targetAgentId =
			parseOptionalString(c.req.query("target_agent_id")) ??
			(shouldEnforceAuthScope(c) && !operator ? scopedAgent.agentId : undefined);
		try {
			const candidates =
				targetAgentId === undefined
					? listAgentPresenceForSession(targetSessionKey)
					: [getAgentPresenceForSessionAgent(targetSessionKey, targetAgentId)].filter(
							(entry): entry is AgentPresence => entry !== null,
						);
			const ordered = [
				...candidates.filter((entry) => entry.agentId === scopedAgent.agentId),
				...candidates.filter((entry) => entry.agentId !== scopedAgent.agentId),
			];
			const readable = new Set(await readableSessionPresence(c, ordered));
			let target: AgentPresence | undefined;
			for (const entry of ordered.filter((candidate) => readable.has(candidate))) {
				if (
					operator ||
					entry.agentId === scopedAgent.agentId ||
					(await canViewSessionOf(scopedAgent.agentId, entry.agentId))
				) {
					target = entry;
					break;
				}
			}
			if (!target) return c.json({ error: "session not found" }, 404);
			const tail = await readTranscriptTail(target.agentId, targetSessionKey, maxMessages);
			return c.json({
				presence: target,
				recentMessages: tail.recentMessages,
				truncated: tail.truncated,
				provenance: {
					presence: "self-reported",
					transcript: tail.available ? "signet-captured-tail" : "unavailable",
					transcriptUpdatedAt: tail.transcriptUpdatedAt,
					transcriptBytes: tail.transcriptBytes,
					bytesRead: tail.bytesRead,
					roles: "user-and-assistant-only",
					untrusted: true,
				},
			});
		} catch (error) {
			logger.error(
				"hooks",
				"Session context inspection failed",
				error instanceof Error ? error : new Error(String(error)),
			);
			return c.json({ error: "Failed to inspect session context" }, 500);
		}
	});

	app.delete("/api/cross-agent/presence/:sessionKey", async (c) => {
		const sessionKey = c.req.param("sessionKey");
		const requestedAgent =
			parseOptionalString(c.req.query("agent_id")) ?? parseOptionalString(c.req.header("x-signet-agent-id"));
		if (c.get("organization") && requestedAgent === undefined) {
			return c.json({ error: "agent_id is required" }, 400);
		}
		const scopedAgent = resolveCrossAgentScope(c, requestedAgent, sessionKey);
		if (scopedAgent.error) {
			return c.json({ error: scopedAgent.error }, 403);
		}
		const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, { context: "sessionKey" });
		if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);
		const anyAgent = requestedAgent === undefined && !shouldEnforceAuthScope(c);
		const removed = removeAgentPresence(sessionKey, anyAgent ? undefined : scopedAgent.agentId);
		return c.json({ removed });
	});
}

async function relayClaimedAcpMessage(attempt: AcpDeliveryAttempt): Promise<AgentMessage> {
	const relay = await relayMessageViaAcp({
		...attempt.request,
		idempotencyKey: attempt.idempotencyKey,
	});
	const receipt: Record<string, unknown> = { status: relay.status, idempotencyKey: attempt.idempotencyKey };
	if (relay.runId) receipt.runId = relay.runId;
	return completeAcpMessageDelivery(attempt.message.id, attempt.leaseToken, {
		status: relay.ok ? "delivered" : relay.indeterminate ? "indeterminate" : "failed",
		error: relay.error,
		receipt,
	});
}

function registerCrossAgentMessages(app: Hono): void {
	app.get("/api/cross-agent/messages", async (c) => {
		const scope = c.req.query("scope");
		if (scope !== undefined && scope !== "all") return c.json({ error: "scope must be 'all' when provided" }, 400);
		const operator = scope === "all";
		if (operator && shouldEnforceAuthScope(c) && c.get("auth")?.claims?.role !== "admin") {
			return c.json({ error: "scope=all requires local mode or an admin token" }, 403);
		}
		const requestedAgent = parseOptionalString(c.req.query("agent_id"));
		const sessionKey = parseOptionalString(c.req.query("session_key"));
		const since = parseOptionalString(c.req.query("since"));
		const includeSent = parseOptionalBoolean(c.req.query("include_sent")) ?? false;
		const includeBroadcast = parseOptionalBoolean(c.req.query("include_broadcast")) ?? true;
		const unreadOnly = parseOptionalBoolean(c.req.query("unread_only")) ?? false;
		const limit = parseOptionalInt(c.req.query("limit")) ?? 100;
		const offset = parseOptionalNonNegativeInt(c.req.query("offset")) ?? 0;
		const order = c.req.query("order") === "asc" ? "asc" : "desc";
		const scopedAgent = resolveCrossAgentScope(c, requestedAgent, sessionKey);
		if (scopedAgent.error) {
			return c.json({ error: scopedAgent.error }, 403);
		}
		const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, {
			context: "session_key",
			requireExisting: true,
		});
		if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);

		const readScope = await messageReadScope(c);
		await gateMessageRead(c, readScope, operator ? undefined : scopedAgent.agentId);
		const page = listAgentMessagePage({
			readScope,
			allAgents: operator,
			agentId: scopedAgent.agentId,
			sessionKey,
			since,
			includeSent,
			includeBroadcast,
			unreadOnly,
			limit,
			offset,
			order,
		});

		return c.json(page);
	});

	app.post("/api/cross-agent/messages/:messageId/ack", async (c) => {
		const payload = await readOptionalJsonObject(c);
		if (payload === null) return c.json({ error: "invalid request body" }, 400);
		const messageId = parseOptionalString(c.req.param("messageId"));
		if (!messageId) return c.json({ error: "messageId is required" }, 400);

		const sessionKey =
			parseOptionalString(payload.sessionKey) ?? parseOptionalString(c.req.header("x-signet-session-key"));
		const scopedAgent = resolveCrossAgentScope(
			c,
			parseOptionalString(payload.agentId) ?? parseOptionalString(c.req.header("x-signet-agent-id")),
			sessionKey,
		);
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);
		const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, { context: "sessionKey" });
		if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);

		if ((await watchMessages(await messageReadScope(c), scopedAgent.agentId)).held)
			throw new Error("classification_pending");

		try {
			return c.json(
				acknowledgeAgentMessage({
					readScope: await messageReadScope(c),
					messageId,
					agentId: scopedAgent.agentId,
					sessionKey,
				}),
			);
		} catch (error) {
			rethrowCoreIsolationError(error);
			if (error instanceof AgentMessageNotFoundError) return c.json({ error: error.message }, 404);
			logger.error(
				"hooks",
				"Cross-agent acknowledgement failed",
				error instanceof Error ? error : new Error(String(error)),
			);
			return c.json({ error: "Failed to acknowledge cross-agent message" }, 500);
		}
	});

	app.post("/api/cross-agent/messages/:messageId/retry", async (c) => {
		const payload = await readOptionalJsonObject(c);
		if (payload === null) return c.json({ error: "invalid request body" }, 400);
		const messageId = parseOptionalString(c.req.param("messageId"));
		if (!messageId) return c.json({ error: "messageId is required" }, 400);
		const scopedAgent = resolveCrossAgentScope(
			c,
			parseOptionalString(payload.agentId) ?? parseOptionalString(c.req.header("x-signet-agent-id")),
			undefined,
		);
		if (scopedAgent.error) return c.json({ error: scopedAgent.error }, 403);

		if ((await watchMessages(await messageReadScope(c), scopedAgent.agentId)).held)
			throw new Error("classification_pending");

		try {
			const attempt = claimAcpMessageDelivery({
				readScope: await messageReadScope(c),
				messageId,
				agentId: scopedAgent.agentId,
				retryIndeterminate: true,
			});
			const message = await relayClaimedAcpMessage(attempt);
			return c.json({ message });
		} catch (error) {
			if (isAgentWriteFenceError(error)) return c.json({ error: "agent_write_fenced" }, 409);
			rethrowCoreIsolationError(error);
			if (error instanceof AgentMessageNotFoundError) return c.json({ error: error.message }, 404);
			const message = error instanceof Error ? error.message : String(error);
			if (
				message.includes("already active") ||
				message.includes("retry limit") ||
				message.includes("not indeterminate")
			) {
				return c.json({ error: message }, 409);
			}
			logger.error("hooks", "ACP retry failed", error instanceof Error ? error : new Error(message));
			return c.json({ error: "ACP retry could not be completed" }, 500);
		}
	});

	app.post("/api/cross-agent/messages", async (c) => {
		const payload = await readOptionalJsonObject(c);
		if (payload === null) {
			return c.json({ error: "invalid request body" }, 400);
		}

		const content = parseOptionalString(payload.content);
		if (!content) {
			return c.json({ error: "content is required" }, 400);
		}
		if (content.length > MAX_CROSS_AGENT_MESSAGE_CHARS) {
			return c.json({ error: `content too large (max ${MAX_CROSS_AGENT_MESSAGE_CHARS} chars)` }, 400);
		}

		const deliveryPathRaw = parseOptionalString(payload.via);
		const deliveryPath = deliveryPathRaw === "acp" ? "acp" : "local";

		const rawType = parseOptionalString(payload.type);
		const parsedType = parseAgentMessageType(rawType);
		if (rawType && !parsedType) {
			return c.json({ error: `unsupported message type '${rawType}'` }, 400);
		}
		const type = parsedType ?? "info";
		const broadcast = parseOptionalBoolean(payload.broadcast) ?? false;
		const fromSessionKey = parseOptionalString(payload.fromSessionKey);
		const scopedSender = resolveCrossAgentScope(c, parseOptionalString(payload.fromAgentId), fromSessionKey);
		if (scopedSender.error) {
			return c.json({ error: scopedSender.error }, 403);
		}
		const fromSessionError = await validateSessionControl(c, fromSessionKey, scopedSender.agentId, {
			context: "fromSessionKey",
			requireExisting: true,
		});
		if (!fromSessionError.ok) return c.json({ error: fromSessionError.error }, 403);
		const toAgentId = parseOptionalString(payload.toAgentId);
		const toSessionKey = parseOptionalString(payload.toSessionKey);
		const hasLocalTarget = broadcast || !!toAgentId || !!toSessionKey;
		if (deliveryPath === "local" && !hasLocalTarget) {
			return c.json({ error: "local target required (toAgentId, toSessionKey, or broadcast=true)" }, 400);
		}

		if (deliveryPath === "local" && toSessionKey && shouldEnforceAuthScope(c)) {
			const targetAgent = toAgentId ?? scopedSender.agentId;
			const target = getAgentPresenceForSessionAgent(currentSessionKey(toSessionKey, targetAgent), targetAgent);
			const visible =
				target !== null &&
				(await readableSessionPresence(c, [target])).length === 1 &&
				(targetAgent === scopedSender.agentId || (await canViewSessionOf(scopedSender.agentId, targetAgent)));
			if (!visible) return c.json({ error: INACTIVE_TARGET_SESSION }, 400);
		}

		let acpRequest:
			| {
					readonly baseUrl: string;
					readonly targetAgentName: string;
					readonly timeoutMs?: number;
					readonly metadata?: Record<string, unknown>;
			  }
			| undefined;
		if (deliveryPath === "acp") {
			const acpPayload = toRecord(payload.acp);
			const baseUrl = parseOptionalString(acpPayload?.baseUrl) ?? parseOptionalString(acpPayload?.url);
			const targetAgentName =
				parseOptionalString(acpPayload?.targetAgentName) ?? parseOptionalString(acpPayload?.agentName);
			if (!baseUrl || !targetAgentName) {
				return c.json({ error: "acp.baseUrl and acp.targetAgentName are required when via='acp'" }, 400);
			}
			acpRequest = {
				baseUrl,
				targetAgentName,
				timeoutMs: parseOptionalInt(acpPayload?.timeoutMs),
				metadata: toRecord(acpPayload?.metadata) ?? undefined,
			};
		}

		let message: AgentMessage;
		try {
			message = await createAgentMessageAsync({
				author: c.get("author"),
				fromAgentId: scopedSender.agentId,
				fromSessionKey,
				toAgentId,
				toSessionKey,
				sessionTargets: shouldEnforceAuthScope(c) ? "sender" : "any",
				content,
				type,
				broadcast,
				deliveryPath,
				deliveryStatus: acpRequest ? "queued" : "delivered",
				acpBaseUrl: acpRequest?.baseUrl,
				acpTargetAgentName: acpRequest?.targetAgentName,
				acpTimeoutMs: acpRequest?.timeoutMs,
				acpMetadata: acpRequest?.metadata,
			});
		} catch (error) {
			if (isAgentWriteFenceError(error)) return c.json({ error: "agent_write_fenced" }, 409);
			if (error instanceof AgentMessageCapacityError) {
				return c.json({ error: error.message }, 429);
			}
			const msg = error instanceof Error ? error.message : String(error);
			return c.json({ error: msg }, 400);
		}

		if (acpRequest) {
			try {
				const attempt = claimAcpMessageDelivery({
					readScope: await messageReadScope(c),
					messageId: message.id,
					agentId: scopedSender.agentId,
				});
				message = await relayClaimedAcpMessage(attempt);
			} catch (error) {
				if (isAgentWriteFenceError(error)) return c.json({ error: "agent_write_fenced" }, 409);
				rethrowCoreIsolationError(error);
				logger.error(
					"hooks",
					"Failed to persist ACP delivery result",
					error instanceof Error ? error : new Error(String(error)),
				);
				return c.json({ error: "ACP delivery result could not be persisted", message }, 500);
			}
		}
		return c.json({ message });
	});
}

function registerCrossAgentStream(app: Hono): void {
	app.get("/api/cross-agent/stream", async (c) => {
		const requestedAgent = parseOptionalString(c.req.query("agent_id"));
		const sessionKey = parseOptionalString(c.req.query("session_key"));
		const project = parseOptionalString(c.req.query("project"));
		const includeSelf = parseOptionalBoolean(c.req.query("include_self")) ?? false;
		const includeSent = parseOptionalBoolean(c.req.query("include_sent")) ?? false;
		const scopedAgent = resolveCrossAgentScope(c, requestedAgent, sessionKey);
		if (scopedAgent.error) {
			return c.json({ error: scopedAgent.error }, 403);
		}
		const sessionError = await validateSessionControl(c, sessionKey, scopedAgent.agentId, {
			context: "session_key",
			requireExisting: true,
		});
		if (!sessionError.ok) return c.json({ error: sessionError.error }, 403);
		const agentId = scopedAgent.agentId;
		let snapshotAudience: ReadonlySet<string> | null;
		let presenceVisible: (authorAgentId: string) => Promise<boolean>;
		try {
			const viewer = await resolveBoardViewer(agentId);
			snapshotAudience = await boardAuthorAudience(viewer);
			presenceVisible = await createBoardEventVisibility(viewer);
		} catch (error) {
			logger.error("hooks", "Presence stream scope failed", error instanceof Error ? error : new Error(String(error)));
			return c.json({ error: "Failed to resolve presence visibility" }, 500);
		}
		const streamReadScope = await messageReadScope(c);
		const snapshotHeld = (await watchMessages(streamReadScope, agentId)).held;
		let presenceQueue: Promise<void> = Promise.resolve();
		const enforced = shouldEnforceAuthScope(c);
		const snapshotPresence = (
			await readableSessionPresence(
				c,
				listAgentPresence({
					agentId,
					sessionKey,
					project,
					includeSelf,
					limit: Number.MAX_SAFE_INTEGER,
					allowedAgentIds: snapshotAudience,
				}),
			)
		).slice(0, 50);

		const sse = openBoundedSse({
			requestSignal: c.req.raw.signal,
			highWaterMarkBytes: 1024 * 1024,
			maxFrameBytes: 512 * 1024,
			heartbeat: { intervalMs: 15_000, comment: "keepalive" },
			onStart(producer) {
				let unsubscribe = (): void => {};
				producer.addDisposer(() => unsubscribe());
				if (producer.signal.aborted) return;
				const writeEvent = (event: unknown): void => {
					producer.write(event);
				};

				writeEvent({
					type: "connected",
					agentId,
					sessionKey,
					project,
					timestamp: new Date().toISOString(),
				});
				if (producer.isClosed) return;

				writeEvent({
					type: "snapshot",
					presence: snapshotPresence,
					messages: snapshotHeld
						? []
						: listAgentMessages({
								readScope: streamReadScope,
								agentId,
								sessionKey,
								includeSent,
								includeBroadcast: true,
								limit: 20,
							}),
					timestamp: new Date().toISOString(),
				});
				if (producer.isClosed) return;

				const nextUnsubscribe = subscribeCrossAgentEvents((event) => {
					if (event.type === "message") {
						presenceQueue = presenceQueue
							.then(async () => {
								if (producer.isClosed) return;
								const readScope = await messageReadScope(c);
								if ((await watchMessages(readScope, agentId)).held) return;
								const page = listAgentMessagePage({
									readScope,
									agentId,
									sessionKey,
									includeSent,
									includeBroadcast: true,
									messageId: event.message.id,
									limit: 1,
								});
								const message = page.items[0];
								if (message) writeEvent({ ...event, message });
							})
							.catch((error: unknown) => {
								logger.warn("hooks", "Message stream visibility failed", {
									error: error instanceof Error ? error.message : String(error),
								});
							});
						return;
					}

					if (event.type === "presence" && !includeSelf && event.presence.agentId === agentId) {
						if (!sessionKey) {
							return;
						}
						if (!event.presence.sessionKey || event.presence.sessionKey === sessionKey) {
							return;
						}
					}
					if (event.type === "presence" && project && event.presence.project !== project) {
						return;
					}

					if (event.type === "presence") {
						presenceQueue = presenceQueue
							.then(async () => {
								if (producer.isClosed || !(await presenceVisible(event.presence.agentId))) return;
								if ((await readableSessionPresence(c, [event.presence])).length === 0) return;
								writeEvent(
									enforced
										? {
												type: event.type,
												action: event.action,
												presence: event.presence,
												timestamp: event.timestamp,
											}
										: event,
								);
							})
							.catch(() => {});
						return;
					}
					writeEvent(event);
				});
				unsubscribe = nextUnsubscribe;
				if (producer.isClosed) unsubscribe();
			},
		});

		return sse.response;
	});
}

function registerSynthesis(app: Hono): void {
	app.get("/api/hooks/synthesis/config", (c) => {
		const config = DEFAULT_SYNTHESIS_WORKER_CONFIG;
		return c.json(config);
	});
	app.post("/api/hooks/synthesis", async (c) => {
		try {
			const body = (await jsonBody(c)()) as SynthesisRequest & { agentId?: string; sessionKey?: string };
			const scopedAgent = resolveScopedAgentId(
				c,
				resolveAgentId({
					agentId: body.agentId ?? c.req.header("x-signet-agent-id"),
					sessionKey: body.sessionKey ?? c.req.header("x-signet-session-key"),
				}),
			);
			if (scopedAgent.error) {
				return c.json({ error: scopedAgent.error }, 403);
			}
			const bindingError = await validateSessionControl(
				c,
				body.sessionKey ?? c.req.header("x-signet-session-key"),
				scopedAgent.agentId,
				{ context: "sessionKey" },
			);
			if (!bindingError.ok) return c.json({ error: bindingError.error }, 403);
			const result = await handleSynthesisRequest(body, { agentId: scopedAgent.agentId });
			return c.json(result);
		} catch (e) {
			logger.error("hooks", "Synthesis request failed", e as Error);
			return c.json({ error: "Synthesis request failed" }, 500);
		}
	});
	app.post("/api/hooks/synthesis/complete", async (c) => {
		return c.json(
			{
				error: "Synthesis completion route retired; use Dreaming",
				code: "SYNTHESIS_COMPLETION_RETIRED",
				version: 1,
				deprecatedRoute: "/api/hooks/synthesis/complete",
				replacement: { method: "POST", path: "/api/dream/trigger" },
				migration: "Dreaming owns manifest-gated MEMORY.md head publication; do not submit content directly.",
			},
			410,
		);
	});
	app.post("/api/synthesis/trigger", (c) =>
		respondOutcome(
			c,
			{ status: "refused", kind: "retired", reason: "MEMORY.md is published by Dreaming" },
			{
				error: "synthesis trigger is retired; use POST /api/dream/trigger",
				code: "SYNTHESIS_TRIGGER_RETIRED",
				replacement: { method: "POST", path: "/api/dream/trigger" },
			},
		),
	);
	app.get("/api/synthesis/status", (c) => {
		const worker = getSynthesisWorker();
		const config = DEFAULT_SYNTHESIS_WORKER_CONFIG;
		const lastRunAt = readLastSynthesisTime();
		return c.json({
			running: worker?.running ?? false,
			lastRunAt: lastRunAt > 0 ? new Date(lastRunAt).toISOString() : null,
			config,
		});
	});
}
function recallAttributedEmbedFn(
	embedFn: typeof fetchEmbedding,
	agentId: string,
	onFailure?: (causeFamily: PipelineCauseFamily) => void,
): (text: string, cfg: EmbeddingConfig, role?: EmbeddingRole) => Promise<number[] | null> {
	return (text, cfg, role) =>
		embedFn(text, cfg, role, {
			usage: { source: role === "query" ? "recall" : "memory-capture", agentId },
			onFailure,
		});
}

const SESSION_LIFECYCLE_HOOKS = [
	"/api/hooks/session-start",
	"/api/hooks/user-prompt-submit",
	"/api/hooks/session-end",
	"/api/hooks/session-checkpoint-extract",
	"/api/hooks/pre-compaction",
	"/api/hooks/compaction-complete",
] as const;

const NOTIFICATION_FENCE_WAIT_MS = 500;

export function registerHooksRoutes(app: Hono): void {
	for (const path of ["/api/hooks/*", "/api/cross-agent", "/api/cross-agent/*"]) {
		app.use(path, async (c, next) => {
			if (["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method) && !c.get("author")) {
				c.header("WWW-Authenticate", "Bearer");
				return c.json({ error: "A write requires an explicit author", reason: "missing_credential" }, 401);
			}
			await next();
		});
	}
	for (const path of SESSION_LIFECYCLE_HOOKS) {
		app.use(path, async (c, next) => requirePermission("remember", authConfig)(c, next));
	}
	app.use("/api/cross-agent", async (c, next) => {
		if (c.req.method === "GET") {
			return requirePermission("recall", authConfig)(c, next);
		}
		return requirePermission("remember", authConfig)(c, next);
	});
	app.use("/api/cross-agent/*", async (c, next) => {
		if (c.req.method === "GET") {
			return requirePermission("recall", authConfig)(c, next);
		}
		return requirePermission("remember", authConfig)(c, next);
	});
	app.use("/api/cross-agent/messages", async (c, next) => {
		if (c.req.method !== "POST") {
			await next();
			return;
		}
		return requireRateLimit("cross-agent-message", authCrossAgentMessageLimiter, authConfig)(c, next);
	});

	registerSessionStart(app);
	registerUserPromptSubmit(app);
	registerNotifications(app);
	registerDirectMessageWake(app);
	registerDirectMessageWakeRelease(app);
	registerHookUploadRoutes(app);
	registerSessionEnd(app);
	registerCaptureRetry(app);
	registerStop(app);
	registerSkillInvocation(app);
	registerCheckpointExtract(app);
	registerRemember(app);
	registerRecall(app);
	registerPreCompaction(app);
	registerCompactionComplete(app);
	registerCrossAgentPresence(app);
	registerCrossAgentMessages(app);
	registerCrossAgentStream(app);
	registerSynthesis(app);
}
