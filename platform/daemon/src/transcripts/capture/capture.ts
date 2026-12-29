import { stripInternalMemoryContext } from "@signet/core";
import { createHash, randomUUID } from "node:crypto";
import { getDbAccessor } from "../../db/owner/accessor";
import { dbOwnerRecordLiveTurn, getDbOwnerForAccessor } from "../../db/owner/runtime";
import { nudgeTranscriptCaptureWorker, scheduleLiveSessionIndex } from "./worker";
import {
	captureTranscriptOwned,
	TranscriptCaptureDeferredError,
	TranscriptCaptureQueuedError,
	type TranscriptCaptureInput,
} from "../store/lifecycle";
import type { WriteAuthor } from "../../auth/audit-owner";
import type { LiveTurnDropReason } from "./owner";
import { ensureCanonicalTranscriptHistory } from "../store/session-transcripts";
import { computeContent } from "../content/client";
import type { CanonicalSnapshot } from "../content/compute";
import type { TranscriptSourceFormat } from "../store/jsonl";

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
	readonly captureJobId?: string;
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
				captureJobId: params.captureJobId,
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
}): Promise<{ readonly id: string; readonly captured: "pending" | "dropped" } | null> {
	const turns = [
		...(params.lastAssistantMessage
			? [{ role: "assistant" as const, content: stripInternalMemoryContext(params.lastAssistantMessage) }]
			: []),
		{ role: "user" as const, content: stripInternalMemoryContext(params.userMessage) },
	];
	const captureId = randomUUID();
	const transcript = formatLivePromptTranscript(params.userMessage, params.lastAssistantMessage);
	const at = new Date().toISOString();
	const intent = {
		id: `tcj_${captureId.replaceAll("-", "")}`,
		lifecycleToken: randomUUID(),
		agentId: params.agentId,
		harness: params.harness,
		sessionKey: params.sessionKey,
		project: params.project,
		sourceIdentity: `live-turns:${captureId}`,
		sourceSha256: createHash("sha256").update(transcript).digest("hex"),
		transcript,
		rawTranscript: JSON.stringify({ schema: "signet.live-turns.v1", author: params.author, turns }),
		capturedAt: at,
	};
	const recorded = await dbOwnerRecordLiveTurn(
		await getDbOwnerForAccessor(getDbAccessor()),
		{ action: "record-turn", at, intent, inline: false, admit: true },
		{ operation: "transcript-capture.record-turn", deadlineMs: 2_000 },
	);
	if (recorded === "rejected") return null;
	nudgeTranscriptCaptureWorker(getDbAccessor());
	return { id: intent.id, captured: recorded === "dropped" ? "dropped" : "pending" };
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
