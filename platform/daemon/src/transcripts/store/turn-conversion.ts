import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import type { DbOwnerMaintenance } from "../../db/maintenance/maintenance";
import type { DbOwnerClient } from "../../db/owner/client";
import { dbOwnerConvertTranscript, dbOwnerReadTranscript } from "../../db/owner/runtime";
import { logger } from "../../runtime/logging/logger";
import { isSystemPressureHigh } from "../../telemetry/pressure/system-pressure";
import { createContentComputeClient } from "../content/client";
import {
	CONTENT_COMPUTE_INLINE_CHARS,
	type TurnConversionResult,
	type TurnPlanExchange,
	type TurnPlanMessage,
} from "../content/compute";
import { computeTurnConversion } from "../content/turn-conversion";
import { computeCopyRelation } from "../content/copy-comparison";
import type { TranscriptCopyRelation } from "./transcript-copy";
import type { TranscriptReadRequest } from "./transcript-reader";
import type {
	ConversionCopy,
	ConversionReply,
	ConversionRequest,
	ConversionSource,
	ConversionStage,
} from "./turn-conversion-owner";
import { TRANSCRIPT_BYTES } from "./turn-parts";
import type { TurnCleanupCursor } from "./turn-rows";

const GIBIBYTE = 1024 ** 3;
const STEP_DEADLINE_MS = 60_000;
export const PUBLISH_DEADLINE_MS = 30_000;
const INDEX_POLL_MS = 250;
const PRESSURE_MS = 5_000;
const IDLE_MS = 60_000;
const START_MS = 1_000;
const WAITING_ROUNDS = 10;
const COPY_INLINE_BYTES = 64 * 1024;
const COPY_BYTES = 2 * TRANSCRIPT_BYTES;

class SourceChanged extends Error {}

export type ConversionOutcome = "converted" | "refused" | "changed";

export function conversionDiskBytes(textBytes: number): number {
	return textBytes * 4 + GIBIBYTE;
}

export async function freeDiskBytes(databasePath: string): Promise<number> {
	const disk = await statfs(dirname(databasePath));
	return disk.bavail * disk.bsize;
}

export async function readConversionStatus(owner: DbOwnerClient, agentId: string | null) {
	const reply = await dbOwnerConvertTranscript(owner, { op: "backlog", agentId }, {});
	if (reply.kind !== "backlog") throw new Error("Expected the transcript conversion backlog");
	const { next, ...backlog } = reply.backlog;
	const requiredBytes = next && conversionDiskBytes(next.bytes);
	const freeBytes = next && (await freeDiskBytes(next.databasePath));
	const short = requiredBytes !== null && freeBytes !== null && freeBytes < requiredBytes;
	return { ...backlog, waitingForDisk: short ? { requiredBytes, freeBytes } : null };
}

async function rest(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return;
	await new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		timer.unref();
		signal.addEventListener("abort", finish, { once: true });
	});
}

async function readForConversion(owner: DbOwnerClient, request: TranscriptReadRequest, signal: AbortSignal) {
	const operation = "maintenance.transcript-conversion.read";
	const page = await dbOwnerReadTranscript(owner, request, { operation, deadlineMs: STEP_DEADLINE_MS, signal });
	if (page.action === "changed") throw new SourceChanged("Transcript changed during its conversion");
	return page;
}

async function compareCopy(
	owner: DbOwnerClient,
	{ copy, pin }: ConversionCopy,
	signal: AbortSignal,
): Promise<TranscriptCopyRelation> {
	if (Math.max(copy.bytes, pin.bytes) > COPY_BYTES) return "different";
	const request = { op: "compare-copy", copy, pin } as const;
	const exchange = async (message: TurnPlanMessage) => {
		if (message.kind !== "read") throw new Error("Expected a transcript read");
		return await readForConversion(owner, message.request, signal);
	};
	if (Math.max(copy.bytes, pin.bytes) <= COPY_INLINE_BYTES) return computeCopyRelation(request, exchange, signal);
	const worker = createContentComputeClient({ memoryLimitBytes: 3 * GIBIBYTE });
	try {
		return await worker.compute(request, signal, exchange);
	} finally {
		await worker.stop();
	}
}

export async function settleTranscriptCopy(
	owner: DbOwnerClient,
	candidate: ConversionCopy,
	signal: AbortSignal,
): Promise<"emptied" | "kept" | "changed"> {
	try {
		const relation = await compareCopy(owner, candidate, signal);
		const holds = relation === "equal" || relation === "prefix";
		const reply = await dbOwnerConvertTranscript(
			owner,
			holds ? { op: "empty-copy", ...candidate } : { op: "keep-copy", copy: candidate.copy },
			{ deadlineMs: PUBLISH_DEADLINE_MS, signal },
		);
		return reply.kind === "changed" ? "changed" : holds ? "emptied" : "kept";
	} catch (error) {
		if (error instanceof SourceChanged) return "changed";
		throw error;
	}
}

async function splitInWorker(
	source: ConversionSource,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<TurnConversionResult> {
	const request = { op: "convert-turns", pin: source.pin } as const;
	if (source.pin.bytes <= CONTENT_COMPUTE_INLINE_CHARS) return computeTurnConversion(request, exchange, signal);
	const worker = createContentComputeClient({ memoryLimitBytes: 3 * GIBIBYTE });
	try {
		return await worker.compute(request, signal, exchange);
	} finally {
		await worker.stop();
	}
}

export async function convertTranscript(
	owner: DbOwnerClient,
	source: ConversionSource,
	signal: AbortSignal,
): Promise<ConversionOutcome> {
	const run = async (request: ConversionRequest, deadlineMs = STEP_DEADLINE_MS): Promise<ConversionReply> => {
		while (isSystemPressureHigh() && !signal.aborted) await rest(INDEX_POLL_MS, signal);
		signal.throwIfAborted();
		const reply = await dbOwnerConvertTranscript(owner, request, { deadlineMs, signal });
		if (reply.kind === "changed") throw new SourceChanged("Transcript changed during its conversion");
		return reply;
	};
	let stage: ConversionStage = { parts: 0, lastId: 0 };
	const exchange = async (message: TurnPlanMessage) => {
		if (
			message.kind === "read" &&
			message.request.action !== "copy" &&
			message.request.pin.revision !== source.pin.revision
		) {
			const cursor = message.request.action === "page" ? message.request.cursor : null;
			const reply = await run({ op: "page", source, cursor });
			if (reply.kind !== "page") throw new Error("Expected a staged transcript page");
			return reply.page;
		}
		if (message.kind === "read") {
			return await readForConversion(owner, message.request, signal);
		}
		if (message.kind !== "stage") throw new Error("Expected staged transcript turns");
		const parts = message.batch.insert.map((part) => ({
			...part,
			position: Buffer.from(part.position).toString("hex"),
		}));
		const reply = await run({ op: "stage", source, parts });
		if (reply.kind !== "staged") throw new Error("Expected staged transcript parts");
		stage = { parts: stage.parts + parts.length, lastId: reply.lastId };
		return undefined;
	};
	try {
		if (source.pin.bytes > TRANSCRIPT_BYTES) {
			await run({ op: "refuse", source, stage: null, reason: "text is over 256 MiB" });
			return "refused";
		}
		while ((await run({ op: "clear", source })).kind === "more") {}
		const { turns, refusal } = await splitInWorker(source, exchange, signal);
		if (refusal !== null) {
			await run({ op: "refuse", source, stage, reason: refusal });
			return "refused";
		}
		await run({ op: "publish", source, stage, turns }, PUBLISH_DEADLINE_MS);
		return "converted";
	} catch (error) {
		if (error instanceof SourceChanged) return "changed";
		throw error;
	}
}

export function startTranscriptConversion(
	maintenance: Pick<DbOwnerMaintenance, "owner" | "queueIsHealthy">,
	{ idleMs = IDLE_MS, freeBytes = freeDiskBytes } = {},
): { readonly open: TurnCleanupCursor | null; stop(): Promise<void> } {
	const { owner } = maintenance;
	const stopping = new AbortController();
	const { signal } = stopping;
	const later = new Set<number>();
	const laterCopies = new Set<string>();
	const failedCopies = new Set<string>();
	let waited = 0;
	let paused = false;
	let open: TurnCleanupCursor | null = null;

	async function settleNextCopy(): Promise<number | null> {
		const reply = await dbOwnerConvertTranscript(
			owner,
			{ op: "next-copy", later: [...laterCopies, ...failedCopies] },
			{ deadlineMs: STEP_DEADLINE_MS, signal },
		);
		if (reply.kind === "indexing") return INDEX_POLL_MS;
		if (reply.kind !== "copy") {
			laterCopies.clear();
			return null;
		}
		const { kind, rowid } = reply.candidate.copy;
		const key = `${kind}:${rowid}`;
		laterCopies.add(key);
		failedCopies.add(key);
		await settleTranscriptCopy(owner, reply.candidate, signal);
		failedCopies.delete(key);
		return 0;
	}

	async function step(): Promise<number> {
		if (isSystemPressureHigh()) return Math.min(PRESSURE_MS, idleMs);
		if (!(await maintenance.queueIsHealthy())) return idleMs;
		const copied = await settleNextCopy();
		if (copied !== null) return copied;
		const reply = await dbOwnerConvertTranscript(
			owner,
			{ op: "next", later: [...later] },
			{ deadlineMs: STEP_DEADLINE_MS, signal },
		);
		if (reply.kind === "indexing") return INDEX_POLL_MS;
		if (reply.kind !== "candidate") return idleMs;
		const { source, rowid, waits, databasePath } = reply.candidate;
		if (waits && ++waited < WAITING_ROUNDS) return idleMs;
		waited = 0;
		const requiredBytes = conversionDiskBytes(source.pin.bytes);
		const available = await freeBytes(databasePath);
		if (available < requiredBytes) {
			if (!paused)
				logger.warn("maintenance", "Transcript conversion paused for disk space", { requiredBytes, available });
			paused = true;
			return idleMs;
		}
		paused = false;
		later.add(rowid);
		open = source.pin.scope;
		const outcome = await convertTranscript(owner, source, signal).finally(() => {
			open = null;
		});
		if (outcome !== "changed") later.delete(rowid);
		if (outcome === "refused")
			logger.warn("maintenance", "Transcript kept as text", { sessionKey: source.pin.scope.sessionKey });
		return 0;
	}

	const finished = (async () => {
		await rest(Math.min(START_MS, idleMs), signal);
		while (!signal.aborted) {
			let delay = idleMs;
			try {
				delay = await step();
			} catch (error) {
				if (!signal.aborted) logger.warn("maintenance", "Transcript conversion failed", { error: String(error) });
			}
			await rest(delay, signal);
		}
	})();
	return {
		get open() {
			return open;
		},
		stop() {
			stopping.abort();
			return finished;
		},
	};
}
