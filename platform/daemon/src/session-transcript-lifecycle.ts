import { withSessionArtifactLease, SessionArtifactLeaseTimeoutError } from "./session-artifact-lease";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { resolveDefaultBasePath } from "@signet/core";
import {
	rememberTranscriptLifecycleSequence,
	withTranscriptLifecycleIntents,
	type TranscriptLifecycleIntent,
} from "./transcript-lifecycle-intents";
import { getDbAccessor, type DbAccessor } from "./db-accessor";
import { TranscriptCaptureQueue } from "./transcript-capture-queue";
import { requireWriteAuthor, type WriteAuthor } from "./auth/audit-owner";
import { upsertSessionTranscriptAsync, getStoredSessionTranscriptInfoAsync } from "./session-transcripts";
import { indexCanonicalTranscriptJsonl } from "./memory-lineage";
import { dbOwnerCaptureTransition, dbOwnerTranscriptOperation, getDbOwnerForAccessor } from "./db-owner-runtime";
import type { CaptureGeneration } from "./transcript-capture-owner";
import { computeContent } from "./content-compute-client";
import { bypassSession, unbypassSession } from "./session-tracker";
import type { writeTranscriptAudit } from "./transcript-audit";
import {
	appendCanonicalTranscriptTurns,
	type writeCanonicalTranscriptSnapshot,
	appendCanonicalTranscriptSnapshotIfMissing,
	canonicalTranscriptPath,
	rewriteReplacingLiveOnlySessions,
	withTranscriptFileLock,
	TranscriptLockTimeoutError,
	sessionSeqCacheKey,
} from "./transcript-jsonl";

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
					readonly transcript: string;
					readonly commit?: CaptureGeneration;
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
					readonly identity: import("./transcript-jsonl").TranscriptIdentity;
					readonly transcript: string;
				}[];
			};
	  }
) & { readonly input: { readonly basePath: string } };

export type TranscriptCaptureAdmission =
	| { readonly status: "admitted"; readonly capture: Exclude<TranscriptCaptureInput, { readonly kind: "audit" }> }
	| { readonly status: "text_required" }
	| import("./transcript-audit").TranscriptAuditWrite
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
			{ operation: "transcripts.capture", deadlineMs: 2_000 },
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

interface CaptureOptions {
	readonly signal?: AbortSignal;
}

export function captureTranscriptOwned(
	input: Extract<TranscriptCaptureInput, { kind: "audit" }>,
	options?: CaptureOptions,
): Promise<import("./transcript-audit").TranscriptAuditWrite | null>;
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
): Promise<import("./transcript-audit").TranscriptAuditWrite | readonly string[] | string | boolean | null> {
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
					await projectCanonicalCapture(capture, text, accessor, true, signal);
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
): Promise<CaptureGeneration | null> {
	const projection = capture.input.projection;
	if (!projection || projection.commit) return projection?.commit ?? null;
	if (!capture.input.sessionKey) throw new Error("Live capture projection requires a session");
	const author = requireWriteAuthor(projection.author);
	const captureId = randomUUID();
	const intent = {
		id: `tcj_${captureId.replaceAll("-", "")}`,
		agentId: capture.input.agentId,
		harness: capture.input.harness,
		sessionKey: capture.input.sessionKey,
		project: capture.input.project ?? null,
		sourceIdentity: `live-turns:${captureId}`,
		sourceSha256: createHash("sha256").update(projection.transcript).digest("hex"),
		transcript: projection.transcript,
		rawTranscript: JSON.stringify({ schema: "signet.live-turns.v1", author, turns: capture.input.turns }),
		capturedAt: capture.input.capturedAt ?? new Date().toISOString(),
	};
	const opened = await dbOwnerCaptureTransition(
		await getDbOwnerForAccessor(accessor),
		{ action: "open-turn", at: new Date().toISOString(), intent },
		{ operation: "transcript-capture.open-turn" },
	);
	if (opened !== 1) throw new Error("Live turn intent was not recorded");
	return {
		id: intent.id,
		agentId: intent.agentId,
		sourceSha256: intent.sourceSha256,
		sourceSizeBytes: null,
		sourceMtimeMs: null,
	};
}

async function commitLiveTurns(
	capture: Extract<CanonicalCapture, { readonly kind: "turns" }>,
	accessor: DbAccessor,
): Promise<boolean> {
	const projection = capture.input.projection;
	const commit = await openLiveTurn(capture, accessor);
	const opened = Boolean(projection && !projection.commit && commit);
	const committing =
		projection && commit ? { ...capture, input: { ...capture.input, projection: { ...projection, commit } } } : capture;
	try {
		const appended = await appendCanonicalTranscriptTurns(committing.input, { lockHeld: true });
		const committed = await projectCanonicalCapture(committing, null, accessor, appended);
		return appended || committed;
	} catch (error) {
		if (opened && commit)
			await dbOwnerCaptureTransition(
				await getDbOwnerForAccessor(accessor),
				{ action: "abandon-turn", job: commit },
				{ operation: "transcript-capture.abandon-turn" },
			);
		throw error;
	}
}

async function projectCanonicalCapture(
	capture: Extract<CanonicalCapture, { readonly kind: "turns" | "snapshot" }>,
	transcript: string | null,
	accessor: DbAccessor,
	changed = true,
	signal?: AbortSignal,
): Promise<boolean> {
	if (capture.kind === "turns") {
		const projection = capture.input.projection;
		if (!projection) return false;
		if (!capture.input.sessionKey) throw new Error("Live capture projection requires a session");
		const present =
			!changed &&
			capture.input.exact !== true &&
			(
				await getStoredSessionTranscriptInfoAsync(capture.input.sessionKey, capture.input.agentId, accessor)
			)?.content.endsWith(projection.transcript) === true;
		const append = {
			author: projection.author,
			sessionKey: capture.input.sessionKey,
			agentId: capture.input.agentId,
			harness: capture.input.harness,
			project: capture.input.project ?? null,
			transcript: projection.transcript,
		};
		if (!projection.commit) throw new Error("Live turn projection requires a durable capture intent");
		requireWriteAuthor(projection.author);
		const at = new Date().toISOString();
		await dbOwnerCaptureTransition(
			await getDbOwnerForAccessor(accessor),
			{
				action: "commit-turn",
				job: projection.commit,
				at,
				index: {
					agentId: append.agentId,
					sessionKey: append.sessionKey,
					harness: append.harness,
					project: append.project,
					answered: capture.input.turns.at(-1)?.role === "assistant",
				},
				projection: present ? null : { ...append, capturedAt: at },
			},
			{ operation: "transcript-capture.commit-turn" },
		);
		return true;
	}
	{
		const projection = capture.input.projection;
		if (!projection || transcript === null) return false;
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
		if (!projection.index) return false;
	}
	const sessionId = capture.input.sessionId ?? capture.input.sessionKey;
	if (!sessionId || transcript === null) throw new Error("Indexed capture requires a session identity and transcript");
	await indexCanonicalTranscriptJsonl({
		agentId: capture.input.agentId,
		sessionId,
		sessionKey: capture.input.sessionKey,
		project: capture.input.project ?? null,
		harness: capture.input.harness,
		capturedAt: capture.input.capturedAt ?? new Date().toISOString(),
		startedAt: null,
		endedAt: capture.kind === "snapshot" ? (capture.input.projection?.endedAt ?? null) : null,
		transcript,
		signal,
	});
	return false;
}

export interface TranscriptDeleteInput {
	readonly readScope?: import("./read-scope").ReadScope;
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
					input: { ...input, basePath: resolveDefaultBasePath() },
				},
				{ operation: "transcripts.delete", lane: "write", deadlineMs: 10_000, signal },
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
