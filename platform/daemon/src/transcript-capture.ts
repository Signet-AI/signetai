import { stripInternalMemoryContext } from "@signet/core";
import { randomUUID } from "node:crypto";
import { getDbAccessor } from "./db-accessor";
import {
	enqueueTranscriptCaptureJob,
	nudgeTranscriptCaptureWorker,
	scheduleLiveSessionIndex,
} from "./transcript-capture-worker";
import {
	captureTranscriptOwned,
	TranscriptCaptureDeferredError,
	type TranscriptCaptureInput,
} from "./session-transcript-lifecycle";
import type { WriteAuthor } from "./auth/audit-owner";
import { ensureCanonicalTranscriptHistory } from "./session-transcripts";
import { computeContent } from "./content-compute-client";
import type { TranscriptSourceFormat } from "./transcript-jsonl";

export async function writeCanonicalTranscriptFromSnapshot(params: {
	readonly basePath: string;
	readonly agentId: string;
	readonly harness: string;
	readonly sessionKey: string | null;
	readonly sessionId?: string | null;
	readonly project?: string | null;
	readonly rawTranscript: string;
	readonly transcript: string;
	readonly prepared?: { readonly snapshot: string; readonly sourceFormat: TranscriptSourceFormat };
	readonly signal?: AbortSignal;
	readonly capturedAt?: string;
	readonly transcriptPath?: string;
	readonly preserveExistingSession?: boolean;
	readonly replaceSourceSnapshot?: boolean;
	readonly projection?: Extract<TranscriptCaptureInput, { kind: "snapshot" }>["input"]["projection"];
}): Promise<string | null> {
	const capturedAt = params.capturedAt;
	if (!params.transcriptPath) await ensureCanonicalTranscriptHistory(params.basePath, params.agentId);
	const { snapshot, sourceFormat } =
		params.prepared ??
		(await computeContent({ op: "snapshot", raw: params.rawTranscript, transcript: params.transcript }, params.signal));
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
				projection: params.projection,
				transcript: snapshot,
				rawTranscript: params.rawTranscript,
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
}): Promise<string | null> {
	const turns = [
		...(params.lastAssistantMessage
			? [{ role: "assistant" as const, content: stripInternalMemoryContext(params.lastAssistantMessage) }]
			: []),
		{ role: "user" as const, content: stripInternalMemoryContext(params.userMessage) },
	];
	return enqueueTranscriptCaptureJob(getDbAccessor(), {
		agentId: params.agentId,
		harness: params.harness,
		sessionKey: params.sessionKey,
		sessionId: params.sessionKey,
		project: params.project,
		basePath: params.basePath,
		transcript: formatLivePromptTranscript(params.userMessage, params.lastAssistantMessage),
		rawTranscript: JSON.stringify({ schema: "signet.live-turns.v1", author: params.author, turns }),
		capturedAt: new Date().toISOString(),
		endedAt: null,
		liveCaptureId: randomUUID(),
	});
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
}): Promise<boolean | "pending"> {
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
				? { author: params.author, transcript: formatLiveAssistantTranscript(params.message) }
				: undefined,
			turns: [{ role: "assistant", content: stripInternalMemoryContext(params.message) }],
		},
	}).catch((error: unknown) => {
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
