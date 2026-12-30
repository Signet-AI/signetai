import { withSessionArtifactLease, SessionArtifactLeaseTimeoutError } from "./artifact-lease";
import { randomUUID } from "node:crypto";
import type {
	IsolationPrincipal,
	PreparedLiveCaptureAdmission,
	PreparedLiveCaptureGrant,
	PreparedLiveCaptureTurn,
} from "@signet/core-binding";
import { currentLogSubject } from "../../runtime/logging/subject";
import { resolve } from "node:path";
import { attemptAsync, resolveWorkspacePath } from "@signet/core";
import { logger } from "../../runtime/logging/logger";
import {
	rememberTranscriptLifecycleSequence,
	withTranscriptLifecycleIntents,
	type TranscriptLifecycleIntent,
} from "./lifecycle-intents";
import { getDbAccessor, type DbAccessor } from "../../db/owner/accessor";
import { TranscriptCaptureQueue } from "../capture/queue";
import { requireWriteAuthor, type WriteAuthor } from "../../auth/audit-owner";
import { upsertSessionTranscriptAsync, getStoredSessionTranscriptInfoAsync } from "./session-transcripts";
import { indexCanonicalTranscriptJsonl } from "../../sources/lifecycle/memory-lineage";
import {
	dbOwnerCaptureTransition,
	dbOwnerPlanLiveTurn,
	dbOwnerTranscriptOperation,
	getDbOwnerForAccessor,
} from "../../db/owner/runtime";
import type { LiveTurnDropReason } from "../capture/owner";
import { computeContent } from "../content/client";
import { bypassSession, unbypassSession } from "../../sessions/tracker";
import type { writeTranscriptAudit } from "./audit";
import {
	appendCanonicalLiveTurns,
	appendCanonicalTranscriptTurns,
	type writeCanonicalTranscriptSnapshot,
	appendCanonicalTranscriptSnapshotIfMissing,
	canonicalTranscriptPath,
	rewriteReplacingLiveOnlySessions,
	withTranscriptFileLock,
	TranscriptLockTimeoutError,
	sessionSeqCacheKey,
} from "./jsonl";

export type TranscriptCaptureInput = (
	| { readonly kind: "audit"; readonly input: Parameters<typeof writeTranscriptAudit>[0] }
	| {
			readonly kind: "backfill";
			readonly input: Parameters<typeof appendCanonicalTranscriptSnapshotIfMissing>[0];
			readonly textDeferred?: true;
	  }
	| {
			readonly kind: "snapshot";
			readonly textDeferred?: true;
			readonly input: Omit<Parameters<typeof writeCanonicalTranscriptSnapshot>[0], "onLegacySessionReplaced"> & {
				readonly rawTranscript?: string;
				readonly projection?: {
					readonly completedAt?: string;
					readonly endedAt: string | null;
					readonly writeSession: boolean;
					readonly preserveExistingContent: boolean;
					readonly capturedAt: string;
					readonly index: boolean;
				};
			};
	  }
	| {
			readonly kind: "turns";
			readonly input: Parameters<typeof appendCanonicalTranscriptTurns>[0] & {
				readonly projection?: {
					readonly author: WriteAuthor;
					readonly principal?: IsolationPrincipal;
					readonly transcript: string;
					readonly commit?: PreparedLiveCaptureGrant;
					readonly queue?: boolean;
				};
			};
	  }
	| {
			readonly kind: "promotion";
			readonly input: {
				readonly basePath: string;
				readonly agentId: string;
				readonly harness: string;
				readonly sessionKey: null;
				readonly replacements: readonly {
					readonly identity: import("./jsonl").TranscriptIdentity;
					readonly transcript: string;
				}[];
			};
	  }
) & { readonly input: { readonly basePath: string } };

export type TranscriptCaptureAdmission =
	| { readonly status: "admitted"; readonly capture: Exclude<TranscriptCaptureInput, { readonly kind: "audit" }> }
	| { readonly status: "text_required" }
	| import("./audit").TranscriptAuditWrite
	| null;

export type TranscriptLifecycleInput =
	| {
			readonly agentId: string;
			readonly sessionKey: string;
			readonly action: "start" | "end" | "status";
			readonly intents?: readonly TranscriptLifecycleIntent[];
	  }
	| { readonly action: "restore"; readonly after?: readonly [string, string] };

export interface TranscriptBypass {
	readonly agent_id: string;
	readonly session_key: string;
}

type CanonicalCapture = Exclude<TranscriptCaptureInput, { readonly kind: "audit" }>;
type CanonicalCaptureResult = readonly string[] | string | boolean | null;
const captureQueues = new WeakMap<DbAccessor, TranscriptCaptureQueue<CanonicalCapture, CanonicalCaptureResult>>();

async function admitCapture(input: TranscriptCaptureInput, accessor: DbAccessor): Promise<TranscriptCaptureAdmission> {
	const owner = await getDbOwnerForAccessor(accessor);
	const admit = (request: TranscriptCaptureInput) =>
		dbOwnerTranscriptOperation<TranscriptCaptureAdmission>(
			owner,
			{ kind: "session_transcript_capture", input: request },
			{
				operation: "transcripts.capture",
				deadlineMs: 2_000,
				workloadClass: request.kind === "turns" && request.input.projection?.commit ? "maintenance" : "foreground",
			},
		);
	if (input.kind !== "snapshot" && input.kind !== "backfill") return admit(input);
	const deferred = await admit(
		input.kind === "snapshot"
			? { ...input, textDeferred: true, input: { ...input.input, transcript: "", rawTranscript: undefined } }
			: { ...input, textDeferred: true, input: { ...input.input, transcript: "" } },
	);
	if (deferred === null) return null;
	if (!("status" in deferred)) throw new Error("Invalid deferred transcript admission");
	if (deferred.status === "text_required") return admit(input);
	const capture = deferred.capture;
	if (capture.kind === "snapshot" && input.kind === "snapshot")
		return {
			status: "admitted",
			capture: {
				kind: "snapshot",
				input: { ...capture.input, transcript: input.input.transcript, rawTranscript: input.input.rawTranscript },
			},
		};
	if (capture.kind === "backfill" && input.kind === "backfill")
		return {
			status: "admitted",
			capture: { kind: "backfill", input: { ...capture.input, transcript: input.input.transcript } },
		};
	throw new Error("Invalid deferred transcript admission");
}

function coveredCapture(active: CanonicalCapture, incoming: CanonicalCapture): boolean {
	return (
		active.kind === "snapshot" &&
		incoming.kind === "snapshot" &&
		active.input.sourcePath === incoming.input.sourcePath &&
		active.input.harness === incoming.input.harness &&
		active.input.sessionId === incoming.input.sessionId &&
		active.input.project === incoming.input.project &&
		active.input.sourceFormat === incoming.input.sourceFormat &&
		active.input.preserveExistingSession === incoming.input.preserveExistingSession &&
		active.input.replaceSourceSnapshot === incoming.input.replaceSourceSnapshot &&
		active.input.rawTranscript === incoming.input.rawTranscript &&
		active.input.transcript === incoming.input.transcript &&
		JSON.stringify(active.input.projection) === JSON.stringify(incoming.input.projection)
	);
}

export async function restoreTranscriptBypasses(): Promise<void> {
	const owner = await getDbOwnerForAccessor(getDbAccessor());
	let after: readonly [string, string] | undefined;
	for (;;) {
		const page = await dbOwnerTranscriptOperation<readonly TranscriptBypass[]>(
			owner,
			{ kind: "session_transcript_lifecycle", input: { action: "restore", after } },
			{ operation: "transcripts.restore-bypass", deadlineMs: 2_000 },
		);
		for (const row of page) bypassSession(row.session_key, { allowUnknown: true, untilEnd: true }, row.agent_id);
		const last = page.at(-1);
		if (page.length < 100 || !last) return;
		after = [last.agent_id, last.session_key];
	}
}

export interface TranscriptLifecycleResult {
	readonly generation: number;
	readonly bypassed: boolean;
	readonly lifecycleIntentSeq: number;
}

export async function updateTranscriptLifecycle(
	input: Exclude<TranscriptLifecycleInput, { readonly action: "restore" }>,
): Promise<TranscriptLifecycleResult> {
	const result = await withTranscriptLifecycleIntents(input, async (intents) => {
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		return dbOwnerTranscriptOperation<TranscriptLifecycleResult>(
			owner,
			{ kind: "session_transcript_lifecycle", input: { ...input, intents } },
			{ operation: "transcripts.lifecycle", deadlineMs: 2_000 },
		);
	});
	if (result.bypassed) bypassSession(input.sessionKey, { allowUnknown: true, untilEnd: true }, input.agentId);
	if (!result.bypassed && result.generation > 0)
		unbypassSession(input.sessionKey, input.agentId, input.action === "status" ? "deletion" : true);
	return result;
}

export interface TranscriptCapturePending {
	readonly status: "pending";
	readonly pendingReason: string;
}

export class TranscriptCapturePendingError extends Error {
	readonly status = "pending";
	constructor(reason: string) {
		super(reason);
		this.name = "TranscriptCapturePendingError";
	}
}

export class TranscriptCaptureDeferredError extends Error {
	readonly captured = "pending";
	readonly jobId: string;
	constructor(jobId: string, cause: unknown) {
		super(
			`Live turn ${jobId} is durable in the canonical transcript; its projection is queued for the capture worker`,
			{
				cause,
			},
		);
		this.name = "TranscriptCaptureDeferredError";
		this.jobId = jobId;
	}
}

export class TranscriptCaptureQueuedError extends Error {
	readonly jobId: string;
	readonly captured: "pending" | "dropped";
	readonly reason: LiveTurnDropReason | null;
	constructor(jobId: string, captured: "pending");
	constructor(jobId: string, captured: "dropped", reason: LiveTurnDropReason);
	constructor(jobId: string, captured: "pending" | "dropped", reason: LiveTurnDropReason | null = null) {
		super(
			captured === "pending"
				? `Live turn ${jobId} is recorded and queued behind earlier turns of its session`
				: reason === "speaker_conflict"
					? `Live turn ${jobId} was not captured: its session belongs to another speaker; a gap is recorded in its place`
					: `Live turn ${jobId} was not captured: the capture backlog is full; a gap is recorded in its place`,
		);
		this.name = "TranscriptCaptureQueuedError";
		this.jobId = jobId;
		this.captured = captured;
		this.reason = reason;
	}
}

interface CaptureOptions {
	readonly signal?: AbortSignal;
}

export function captureTranscriptOwned(
	input: Extract<TranscriptCaptureInput, { kind: "audit" }>,
	options?: CaptureOptions,
): Promise<import("./audit").TranscriptAuditWrite | null>;
export function captureTranscriptOwned(
	input: Extract<TranscriptCaptureInput, { kind: "turns" }>,
	options?: CaptureOptions,
): Promise<boolean>;
export function captureTranscriptOwned(
	input: Extract<TranscriptCaptureInput, { kind: "snapshot" }>,
	options?: CaptureOptions,
): Promise<string | null>;
export function captureTranscriptOwned(
	input: Extract<TranscriptCaptureInput, { kind: "backfill" }>,
	options?: CaptureOptions,
): Promise<string | null>;
export function captureTranscriptOwned(
	input: Extract<TranscriptCaptureInput, { kind: "promotion" }>,
	options?: CaptureOptions,
): Promise<readonly string[]>;
export async function captureTranscriptOwned(
	input: TranscriptCaptureInput,
	options?: CaptureOptions,
): Promise<import("./audit").TranscriptAuditWrite | readonly string[] | string | boolean | null> {
	const accessor = getDbAccessor();
	const admitted: TranscriptCaptureAdmission =
		input.kind === "turns"
			? {
					status: "admitted",
					capture: { ...input, input: { ...input.input, basePath: resolve(input.input.basePath) } },
				}
			: await admitCapture(input, accessor);
	if (input.kind === "audit") {
		if (admitted === null || "latestPath" in admitted) return admitted;
		throw new Error("Invalid transcript audit admission");
	}
	if (!admitted) return input.kind === "turns" ? false : input.kind === "promotion" ? [] : null;
	if (!("capture" in admitted)) throw new Error("Invalid canonical transcript admission");
	let queue = captureQueues.get(accessor);
	if (!queue) {
		queue = new TranscriptCaptureQueue(
			(capture, signal) => performCanonicalCapture(capture, accessor, signal),
			coveredCapture,
		);
		captureQueues.set(accessor, queue);
	}
	const identity = admitted.capture.input;
	return queue.run(
		JSON.stringify([identity.basePath, identity.agentId, identity.sessionKey]),
		admitted.capture,
		options?.signal,
	);
}

async function performCanonicalCapture(
	input: CanonicalCapture,
	accessor: DbAccessor,
	signal?: AbortSignal,
): Promise<CanonicalCaptureResult> {
	try {
		return await withTranscriptFileLock(
			canonicalTranscriptPath(input.input.basePath, input.input.harness),
			async () => {
				const admitted = await admitCapture(input, accessor);
				if (!admitted) return input.kind === "turns" ? false : input.kind === "promotion" ? [] : null;
				if (!("capture" in admitted)) throw new Error("Invalid canonical transcript admission");
				const capture = admitted.capture;
				if (capture.input.basePath !== input.input.basePath)
					throw new Error("Transcript capture workspace changed under its lock");
				if (capture.kind === "turns") return await commitLiveTurns(capture, accessor);
				if (capture.kind === "snapshot") {
					const { text } = await computeContent({ op: "write-snapshot", input: capture.input }, signal);
					if (text === null) return null;
					await projectCanonicalCapture(capture, text, accessor, signal);
					return text;
				}
				if (capture.kind === "backfill")
					return appendCanonicalTranscriptSnapshotIfMissing(capture.input, undefined, { lockHeld: true });
				const replacements = new Map(
					capture.input.replacements.map((entry) => [sessionSeqCacheKey(entry.identity), entry]),
				);
				await rewriteReplacingLiveOnlySessions(
					canonicalTranscriptPath(capture.input.basePath, capture.input.harness),
					replacements,
					{ lockHeld: true },
				);
				return [...replacements.keys()];
			},
			{ timeoutMs: 250 },
		);
	} catch (error) {
		if (error instanceof TranscriptLockTimeoutError) throw new TranscriptCapturePendingError(error.message);
		throw error;
	}
}

async function openLiveTurn(
	capture: Extract<CanonicalCapture, { readonly kind: "turns" }>,
	accessor: DbAccessor,
): Promise<PreparedLiveCaptureGrant | null> {
	const projection = capture.input.projection;
	if (!projection || projection.commit) return projection?.commit ?? null;
	if (!capture.input.sessionKey) throw new Error("Live capture projection requires a session");
	const author = requireWriteAuthor(projection.author);
	const principal =
		projection.principal ??
		(author.credential === "local" && author.userId === null ? ({ kind: "local" } as const) : null);
	if (!principal) throw new Error("Live turn capture requires an authorized principal");
	const { agentId, sessionKey, harness } = capture.input;
	const subject = currentLogSubject();
	const compartmentId =
		subject?.agentId === agentId && subject.sessionKey === sessionKey ? subject.compartmentId : null;
	if (compartmentId === "unresolved") throw new Error("Live turn capture destination is unresolved");
	const turns = capture.input.turns.map((turn): PreparedLiveCaptureTurn => {
		if (turn.role !== "user" && turn.role !== "assistant") throw new Error("Invalid live capture role");
		return { role: turn.role, content: turn.content };
	});
	const now = new Date().toISOString();
	const deadlineMs = 2_000;
	const owner = await getDbOwnerForAccessor(accessor);
	const recorded = await owner.submit<PreparedLiveCaptureAdmission | null>(
		{
			kind: "domain",
			ownerKind: "transcript_capture_transition",
			command: {
				op: "capture.recordPreparedLiveTurn",
				payload: {
					requestId: randomUUID(),
					now,
					deadlineMs,
					actor: { kind: "principal", principal },
					target: {
						kind: "agent",
						scope: { agentId, sessionKey, project: capture.input.project ?? null, compartmentId },
					},
					input: {
						input: {
							author,
							harness,
							capturedAt: capture.input.capturedAt ?? now,
							mode: projection.queue ? "queued" : "inline",
							turns,
						},
					},
				},
			},
		},
		{ lane: "write", operation: "transcript-capture.record-turn", deadlineMs },
	).result;
	if (!recorded) throw new Error("Live turn intent was not recorded");
	if (recorded.captured === "dropped") throw new TranscriptCaptureQueuedError(recorded.id, "dropped", recorded.reason);
	if (recorded.captured === "pending") throw new TranscriptCaptureQueuedError(recorded.id, "pending");
	return recorded.grant;
}

async function commitLiveTurns(
	capture: Extract<CanonicalCapture, { readonly kind: "turns" }>,
	accessor: DbAccessor,
): Promise<boolean> {
	const projection = capture.input.projection;
	const commit = await openLiveTurn(capture, accessor);
	if (!projection || !commit) return await appendCanonicalTranscriptTurns(capture.input, { lockHeld: true });
	const sessionKey = capture.input.sessionKey;
	if (!sessionKey) throw new Error("Live capture projection requires a session");
	const owner = await getDbOwnerForAccessor(accessor);
	const workloadClass = projection.commit ? "maintenance" : "foreground";
	let appended = false;
	let dropped: LiveTurnDropReason | null = null;
	try {
		const plan = await dbOwnerPlanLiveTurn(
			owner,
			{ action: "plan-turn", grant: commit },
			{ operation: "transcript-capture.plan-turn", workloadClass },
		);
		if (plan.waiting && projection.commit)
			throw new TranscriptCapturePendingError("An earlier live turn of this session is still queued");
		dropped = plan.dropped;
		const { outcome, rebuild } = await appendCanonicalLiveTurns(
			{
				...capture.input,
				capturedAt: commit.capturedAt,
				...(dropped ? { turns: [] } : {}),
				replay: projection.commit !== undefined,
				gaps: plan.gaps,
				gapMarker: plan.marker,
			},
			{ lockHeld: true },
		);
		appended = true;
		const superseded = outcome === "superseded";
		const present =
			outcome === "unchanged" &&
			capture.input.exact !== true &&
			(await getStoredSessionTranscriptInfoAsync(sessionKey, capture.input.agentId, accessor))?.content.endsWith(
				projection.transcript,
			) === true;
		const at = new Date().toISOString();
		const target = {
			agentId: capture.input.agentId,
			sessionKey,
			harness: capture.input.harness,
			project: capture.input.project ?? null,
		};
		await dbOwnerCaptureTransition(
			owner,
			{
				action: "commit-turn",
				job: commit,
				at,
				index: { ...target, answered: capture.input.turns.at(-1)?.role === "assistant" },
				projection: {
					...target,
					author: requireWriteAuthor(projection.author),
					transcript: projection.transcript,
					capturedAt: at,
				},
				present,
				superseded,
				rebuild: outcome === "filled" ? (rebuild ?? null) : null,
			},
			{ operation: "transcript-capture.commit-turn", workloadClass },
		);
	} catch (error) {
		if (projection.commit || (error instanceof Error && "code" in error && error.code === "AUTHORITY_CHANGED"))
			throw error;
		if (!appended) {
			await dbOwnerCaptureTransition(
				owner,
				{ action: "abandon-turn", job: commit },
				{ operation: "transcript-capture.abandon-turn" },
			);
			throw error;
		}
		const deferred = await attemptAsync(() =>
			dbOwnerCaptureTransition(
				owner,
				{ action: "defer-turn", job: commit, at: new Date().toISOString() },
				{ operation: "transcript-capture.defer-turn" },
			),
		);
		if (deferred === 0) throw error;
		if (deferred === undefined)
			logger.warn("transcripts", "Live turn stays processing until the next boot recovers it", {
				jobId: commit.lease.jobId,
				error: error instanceof Error ? error.message : String(error),
			});
		throw new TranscriptCaptureDeferredError(commit.lease.jobId, error);
	}
	if (dropped && !projection.commit) throw new TranscriptCaptureQueuedError(commit.lease.jobId, "dropped", dropped);
	return true;
}

async function projectCanonicalCapture(
	capture: Extract<CanonicalCapture, { readonly kind: "snapshot" }>,
	transcript: string,
	accessor: DbAccessor,
	signal?: AbortSignal,
): Promise<void> {
	const projection = capture.input.projection;
	if (!projection) return;
	if (capture.input.sessionKey && projection.writeSession) {
		const written = await upsertSessionTranscriptAsync(
			capture.input.sessionKey,
			transcript,
			capture.input.harness,
			capture.input.project ?? null,
			capture.input.agentId,
			projection.capturedAt,
			accessor,
			{
				completedAt: projection.completedAt,
				preserveExistingContent: projection.preserveExistingContent,
				signal,
			},
		);
		if (!written) throw new Error("Snapshot capture projection was not committed");
	}
	if (!projection.index) return;
	const sessionId = capture.input.sessionId ?? capture.input.sessionKey;
	if (!sessionId) throw new Error("Indexed capture requires a session identity and transcript");
	await indexCanonicalTranscriptJsonl({
		agentId: capture.input.agentId,
		sessionId,
		sessionKey: capture.input.sessionKey,
		project: capture.input.project ?? null,
		harness: capture.input.harness,
		capturedAt: capture.input.capturedAt ?? new Date().toISOString(),
		startedAt: null,
		endedAt: projection.endedAt ?? null,
		transcript,
		signal,
	});
}

export interface TranscriptDeleteInput {
	readonly purge?: import("@signet/core-binding").TranscriptDeletion["purge"];
	readonly principal?: import("@signet/core-binding").IsolationPrincipal;
	readonly readScope?: import("../../recall/scope/read-scope").ReadScope;
	readonly generation?: number;
	readonly basePath: string;
	readonly sessionKey: string;
	readonly agentId: string;
	readonly project?: string;
	readonly hard: boolean;
	readonly changedBy: string;
	readonly live?: { readonly harness: string; readonly project: string | null };
}

export type TranscriptDeleteResult =
	| { readonly status: "not_found" }
	| { readonly status: "conflict"; readonly generation: number }
	| {
			readonly status: "complete" | "pending";
			readonly lifecycleIntentSeq: number;
			readonly counts: Readonly<Record<string, number>>;
			readonly retainedPinned: number;
			readonly generation: number;
			readonly bypassed: boolean;
			readonly pendingReason?: string;
	  };

export async function deleteSessionTranscript(
	input: Omit<TranscriptDeleteInput, "basePath">,
	signal?: AbortSignal,
): Promise<TranscriptDeleteResult | TranscriptCapturePending> {
	const owner = await getDbOwnerForAccessor(getDbAccessor());
	try {
		const result = await withSessionArtifactLease(input, true, async () =>
			dbOwnerTranscriptOperation<TranscriptDeleteResult>(
				owner,
				{
					kind: "session_transcript_delete",
					input: { ...input, basePath: resolveWorkspacePath().path },
				},
				{
					operation: "transcripts.delete",
					lane: "write",
					workloadClass: input.purge?.kind === "agentPurge" ? "maintenance" : "foreground",
					deadlineMs: 10_000,
					signal,
				},
			),
		);
		if (result.status === "complete" || result.status === "pending")
			rememberTranscriptLifecycleSequence(result.lifecycleIntentSeq);
		if ((result.status === "complete" || result.status === "pending") && result.bypassed) {
			bypassSession(input.sessionKey, { allowUnknown: true, untilEnd: true }, input.agentId);
		}
		return result;
	} catch (error) {
		if (error instanceof SessionArtifactLeaseTimeoutError) return { status: "pending", pendingReason: error.message };
		throw error;
	}
}
