import { stripInternalMemoryContext } from "@signet/core";
import type { IsolationPrincipal, LiveCaptureAdmission } from "@signet/core-binding";
import { getDbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { nudgeTranscriptCaptureWorker, scheduleLiveSessionIndex } from "./worker";
import {
	captureTranscriptOwned,
	TranscriptCaptureDeferredError,
	TranscriptCaptureQueuedError,
	type TranscriptCaptureInput,
} from "../store/lifecycle";
import type { WriteAuthor } from "../../auth/audit-owner";
import type { CaptureGeneration, LiveTurnDropReason } from "./owner";
import { ensureCanonicalTranscriptHistory } from "../store/session-transcripts";
import { computeContent } from "../content/client";
import type { CanonicalSnapshot } from "../content/compute";
import type { TranscriptSourceFormat } from "../store/jsonl";
import { currentLogSubject } from "../../runtime/logging/subject";

export async function writeCanonicalTranscriptFromSnapshot(params: {
	readonly basePath: string;
	readonly agentId: string;
	readonly harness: string;
	readonly sessionKey: string | null;
	readonly sessionId?: string | null;
	readonly project?: string | null;
	readonly rawTranscript?: string;
	readonly toolOutput?: boolean;
	readonly sourceEvidence?: string | null;
	readonly transcript: string;
	readonly prepared?: { readonly snapshot: string; readonly sourceFormat: TranscriptSourceFormat };
	readonly signal?: AbortSignal;
	readonly capturedAt?: string;
	readonly transcriptPath?: string;
	readonly preserveExistingSession?: boolean;
	readonly replaceSourceSnapshot?: boolean;
	readonly captureJob?: CaptureGeneration;
	readonly projection?: Extract<TranscriptCaptureInput, { kind: "snapshot" }>["input"]["projection"];
}): Promise<CanonicalSnapshot | null> {
	const capturedAt = params.capturedAt;
	if (!params.transcriptPath) await ensureCanonicalTranscriptHistory(params.basePath, params.agentId);
	const { snapshot, sourceFormat } =
		params.prepared ??
		(await computeContent(
			{ op: "snapshot", raw: params.rawTranscript ?? "", transcript: params.transcript },
			params.signal,
		));
	const captured = await captureTranscriptOwned(
		{
			kind: "snapshot",
			input: {
				basePath: params.basePath,
				agentId: params.agentId,
				harness: params.harness,
				sessionKey: params.sessionKey,
				sessionId: params.sessionId,
				project: params.project ?? null,
				capturedAt,
				sourceFormat,
				sourcePath: params.transcriptPath,
				preserveExistingSession: params.preserveExistingSession,
				replaceSourceSnapshot: params.replaceSourceSnapshot,
				captureJob: params.captureJob,
				projection: params.projection,
				transcript: snapshot,
				rawTranscript: params.rawTranscript,
				toolOutput: params.toolOutput,
				sourceEvidence: params.sourceEvidence,
			},
		},
		{ signal: params.signal },
	);
	return captured;
}

export async function enqueueLivePromptCapture(params: {
	readonly author: WriteAuthor;
	readonly basePath: string;
	readonly agentId: string;
	readonly harness: string;
	readonly sessionKey: string;
	readonly project: string | null;
	readonly userMessage: string;
	readonly lastAssistantMessage?: string;
	readonly principal?: IsolationPrincipal;
	readonly compartmentId?: number | null;
	readonly onAdmitted?: (wake: () => void) => void;
}): Promise<LiveCaptureAdmission | null> {
	const principal =
		params.principal ??
		(params.author.credential === "local" && params.author.userId === null ? ({ kind: "local" } as const) : null);
	if (!principal) throw new Error("Live prompt capture requires an authorized principal");
	const subject = currentLogSubject();
	const compartment =
		params.compartmentId ??
		(subject?.agentId === params.agentId && subject.sessionKey === params.sessionKey ? subject.compartmentId : null);
	if (compartment === "unresolved") throw new Error("Live prompt capture destination is unresolved");
	const accessor = getDbAccessor();
	const owner = await getDbOwnerForAccessor(accessor);
	const deadlineMs = 2_000;
	const assistant = params.lastAssistantMessage;
	const recorded = await owner.submit<LiveCaptureAdmission | null>(
		{
			kind: "domain",
			ownerKind: "transcript_capture_transition",
			command: {
				op: "capture.recordLivePrompt",
				payload: {
					requestId: crypto.randomUUID(),
					now: new Date().toISOString(),
					deadlineMs,
					actor: { kind: "principal", principal },
					target: {
						kind: "agent",
						scope: {
							agentId: params.agentId,
							project: params.project,
							sessionKey: params.sessionKey,
							compartmentId: compartment,
						},
					},
					input: {
						input: {
							author: params.author,
							basePath: params.basePath,
							harness: params.harness,
							userMessage: stripInternalMemoryContext(params.userMessage),
							...(assistant === undefined ? {} : { lastAssistantMessage: stripInternalMemoryContext(assistant) }),
						},
					},
				},
			},
		},
		{ lane: "write", operation: "transcript-capture.record-turn", deadlineMs },
	).result;
	if (recorded) {
		const wake = () => nudgeTranscriptCaptureWorker(accessor);
		if (params.onAdmitted) params.onAdmitted(wake);
		else wake();
	}
	return recorded;
}

export async function appendCanonicalLiveTranscriptTurns(params: {
	readonly basePath: string;
	readonly agentId: string;
	readonly harness: string;
	readonly sessionKey: string;
	readonly project?: string | null;
	readonly userMessage: string;
	readonly lastAssistantMessage?: string;
}): Promise<boolean> {
	const capturedAt = new Date().toISOString();
	await ensureCanonicalTranscriptHistory(params.basePath, params.agentId);
	return captureTranscriptOwned({
		kind: "turns",
		input: {
			basePath: params.basePath,
			agentId: params.agentId,
			harness: params.harness,
			sessionKey: params.sessionKey,
			project: params.project ?? null,
			capturedAt,
			sourceFormat: "live",
			turns: [
				...(params.lastAssistantMessage
					? [{ role: "assistant" as const, content: stripInternalMemoryContext(params.lastAssistantMessage) }]
					: []),
				{ role: "user" as const, content: stripInternalMemoryContext(params.userMessage) },
			],
		},
	});
}

export async function appendCanonicalLiveAssistantTurn(params: {
	readonly basePath: string;
	readonly agentId: string;
	readonly harness: string;
	readonly sessionKey: string;
	readonly project?: string | null;
	readonly message: string;
	readonly author?: WriteAuthor;
	readonly principal?: IsolationPrincipal;
	readonly queue?: boolean;
}): Promise<boolean | "pending" | { readonly dropped: LiveTurnDropReason }> {
	const capturedAt = new Date().toISOString();
	await ensureCanonicalTranscriptHistory(params.basePath, params.agentId);
	const appended = await captureTranscriptOwned({
		kind: "turns",
		input: {
			basePath: params.basePath,
			agentId: params.agentId,
			harness: params.harness,
			sessionKey: params.sessionKey,
			project: params.project ?? null,
			capturedAt,
			sourceFormat: "live",
			projection: params.author
				? {
						author: params.author,
						principal: params.principal,
						transcript: formatLiveAssistantTranscript(params.message),
						...(params.queue ? { queue: true } : {}),
					}
				: undefined,
			turns: [{ role: "assistant", content: stripInternalMemoryContext(params.message) }],
		},
	}).catch((error: unknown) => {
		if (error instanceof TranscriptCaptureQueuedError) {
			nudgeTranscriptCaptureWorker(getDbAccessor());
			return error.captured === "dropped" ? { dropped: error.reason ?? "backlog_full" } : ("pending" as const);
		}
		if (!(error instanceof TranscriptCaptureDeferredError)) throw error;
		nudgeTranscriptCaptureWorker(getDbAccessor());
		return "pending" as const;
	});
	if (params.author) scheduleLiveSessionIndex(getDbAccessor());
	return appended;
}

export function formatLiveAssistantTranscript(message: string): string {
	const clean = stripInternalMemoryContext(message).trim();
	return clean ? `Assistant: ${clean}` : "";
}

export function formatLivePromptTranscript(userMessage: string, lastAssistantMessage?: string): string {
	const cleanUserMessage = stripInternalMemoryContext(userMessage);
	const cleanAssistantMessage = lastAssistantMessage ? stripInternalMemoryContext(lastAssistantMessage) : "";
	return [cleanAssistantMessage ? `Assistant: ${cleanAssistantMessage}` : "", `User: ${cleanUserMessage}`]
		.filter((turn) => turn.trim().length > 0)
		.join("\n");
}
