import { normalizeSessionKey } from "../../sessions/end-state";
import { attemptAsync } from "@signet/core";
import type { TranscriptSkillScan } from "../content/compute";
import { computeContent } from "../content/client";
import { CLIENT_TRANSCRIPT_MAX_BYTES, ClientTranscriptRefusedError } from "./client-file";
import { logger } from "../../runtime/logging/logger.js";
import {
	type CaptureJobRef,
	type SkillInvocationRecord,
	admitSkillScan,
	recordSkillInvocations,
	SKILL_INVOCATION_BATCH_SIZE,
} from "./skill-invocations";

interface SkillScanTarget {
	readonly harness: string;
	readonly agentId: string;
	readonly origin?: string;
	readonly expectedSessionId?: string;
	readonly captureJob?: CaptureJobRef;
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
	readonly startedAt?: string;
}

interface TranscriptFileTarget {
	readonly transcriptPath: string;
	readonly agentsDir: readonly string[];
}

interface TranscriptContentTarget {
	readonly raw: string;
	readonly size: number;
	readonly source: string;
}

type BackgroundScan = Pick<SkillScanTarget, "harness" | "agentId" | "expectedSessionId" | "signal"> &
	(TranscriptFileTarget | TranscriptContentTarget);
const BACKGROUND_SCAN_LIMIT = 32;
const backgroundScans = new Map<string, { args: BackgroundScan & { readonly startedAt: string }; pending: boolean }>();
const backgroundQueue: string[] = [];
let backgroundActive: string | null = null;

function startBackgroundScan(): void {
	if (backgroundActive !== null) return;
	const key = backgroundQueue.shift();
	if (key === undefined) return;
	const state = backgroundScans.get(key);
	if (!state) return;
	backgroundActive = key;
	state.pending = false;
	const target = state.args;
	setImmediate(() => {
		void attemptAsync(async () => {
			try {
				if (!target.signal?.aborted && "transcriptPath" in target)
					await recordSkillsFromTranscript({ ...target, deadlineMs: 30_000 });
				if (!target.signal?.aborted && "raw" in target)
					await recordSkillsFromContent({ ...target, deadlineMs: 30_000 });
			} catch (error) {
				logger.warn("skills", "Background transcript skill scan failed", {
					agentId: target.agentId,
					sessionKey: target.expectedSessionId,
					reason: error instanceof Error ? error.message : String(error),
				});
				throw error;
			} finally {
				const refresh = state.pending && !state.args.signal?.aborted;
				if (refresh) backgroundQueue.push(key);
				if (!refresh) backgroundScans.delete(key);
				backgroundActive = null;
				startBackgroundScan();
			}
		});
	});
}

export function scheduleTranscriptSkillScan(args: BackgroundScan): void {
	if (args.signal?.aborted) return;
	const key = JSON.stringify([
		args.agentId,
		args.expectedSessionId ?? null,
		"transcriptPath" in args ? ["path", args.transcriptPath] : ["content", args.source],
	]);
	const target = { ...args, startedAt: new Date().toISOString() };
	const running = backgroundScans.get(key);
	if (running) {
		running.args = target;
		running.pending = backgroundActive === key;
		return;
	}
	if (backgroundScans.size >= BACKGROUND_SCAN_LIMIT) {
		logger.warn("skills", "Background transcript skill scan rejected", {
			agentId: args.agentId,
			sessionKey: args.expectedSessionId,
			reason: "capacity",
			limit: BACKGROUND_SCAN_LIMIT,
		});
		return;
	}
	backgroundScans.set(key, { args: target, pending: false });
	backgroundQueue.push(key);
	startBackgroundScan();
}

export async function recordSkillsFromTranscript(args: SkillScanTarget & TranscriptFileTarget): Promise<void> {
	if (args.transcriptPath.trim().length === 0) return;
	try {
		await recordScan(args, args.transcriptPath, (signal) =>
			computeContent(
				{
					op: "skills",
					path: args.transcriptPath,
					agentsDir: args.agentsDir,
					maxBytes: CLIENT_TRANSCRIPT_MAX_BYTES,
					expectedBytes: null,
				},
				signal,
			),
		);
	} catch (err) {
		if (!(err instanceof ClientTranscriptRefusedError)) throw err;
		if (err.code === "too_large")
			logger.warn("skills", "Transcript scan skipped for oversized file", {
				path: args.transcriptPath,
				maxSize: CLIENT_TRANSCRIPT_MAX_BYTES,
			});
		else logger.debug("skills", "Transcript scan skipped", { path: args.transcriptPath, code: err.code });
	}
}

export async function recordSkillsFromContent(
	args: SkillScanTarget & ({ readonly source: string; readonly scan: TranscriptSkillScan } | TranscriptContentTarget),
): Promise<void> {
	await recordScan(args, args.source, async (signal) => {
		if ("scan" in args) return args.scan;
		if (args.size > CLIENT_TRANSCRIPT_MAX_BYTES) return { status: "skipped", reason: "oversized", size: args.size };
		return computeContent({ op: "skills-content", raw: args.raw }, signal);
	});
}

async function recordScan(
	args: SkillScanTarget,
	path: string,
	run: (signal: AbortSignal) => Promise<TranscriptSkillScan>,
): Promise<void> {
	const startedAt = args.startedAt ?? new Date().toISOString();
	const deadline = performance.now() + (args.deadlineMs ?? 30_000);
	const timeout = new AbortController();
	const timer = setTimeout(
		() => timeout.abort(new Error("Transcript skill scan deadline exceeded")),
		Math.max(0, deadline - performance.now()),
	);
	const signal = args.signal ? AbortSignal.any([args.signal, timeout.signal]) : timeout.signal;
	try {
		signal.throwIfAborted();
		const generations = new Map<string, number>();
		const generation = async (sessionId: string): Promise<number> => {
			const key = normalizeSessionKey(sessionId);
			const known = generations.get(key);
			if (known !== undefined) return known;
			const admitted = await admitSkillScan(
				args.agentId,
				sessionId,
				{ signal, deadlineMs: deadline - performance.now() },
				startedAt,
			);
			generations.set(key, admitted);
			return admitted;
		};
		const scanGeneration = args.expectedSessionId ? await generation(args.expectedSessionId) : undefined;
		if (scanGeneration !== undefined && scanGeneration < 0) {
			logger.warn("skills", "Transcript skill scan skipped", {
				agentId: args.agentId,
				sessionKey: args.expectedSessionId,
				path,
				reason: "session_deleted",
			});
			return;
		}
		const scan = await run(signal);
		signal.throwIfAborted();
		if (scan.status === "skipped") {
			logger.warn("skills", "Transcript skill scan skipped", {
				agentId: args.agentId,
				sessionKey: args.expectedSessionId,
				path,
				reason: scan.reason,
				size: scan.size ?? null,
			});
			return;
		}
		if (scan.status !== "parsed") throw new Error(`Transcript skill scan unfinished: ${scan.status}: ${scan.error}`);
		let batch: SkillInvocationRecord[] = [];
		const flush = async (): Promise<void> => {
			signal.throwIfAborted();
			const remaining = deadline - performance.now();
			if (remaining <= 0) throw new Error("Transcript skill scan deadline exceeded");
			await recordSkillInvocations(batch, { signal, deadlineMs: remaining });
			batch = [];
		};
		for (const rec of scan.records) {
			if (args.expectedSessionId && normalizeSessionKey(rec.sessionId) !== normalizeSessionKey(args.expectedSessionId))
				continue;
			const sessionId = rec.sessionId || args.expectedSessionId;
			const currentGeneration = sessionId ? await generation(sessionId) : undefined;
			if (currentGeneration !== undefined && currentGeneration < 0) continue;
			batch.push({
				skillName: rec.skillName,
				agentId: args.agentId,
				source: "agent",
				latencyMs: rec.latencyMs,
				success: rec.success,
				harness: args.harness,
				sessionId,
				toolUseId: rec.toolUseId,
				cwd: rec.cwd,
				args: rec.args,
				origin: args.origin ?? "scan",
				createdAt: rec.createdAtMs > 0 ? new Date(rec.createdAtMs).toISOString() : undefined,
				captureJob: args.captureJob,
				scanGeneration: currentGeneration,
			});
			if (batch.length === SKILL_INVOCATION_BATCH_SIZE) await flush();
		}
		if (batch.length) await flush();
	} finally {
		clearTimeout(timer);
	}
}
