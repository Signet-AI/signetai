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

export const MAX_TRANSCRIPT_SCAN_BYTES = 50 * 1024 * 1024;

interface SkillScanTarget {
	readonly harness: string;
	readonly agentId: string;
	readonly agentsDir: readonly string[];
	readonly origin?: string;
	readonly expectedSessionId: string;
	readonly captureJob?: CaptureJobRef;
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
}

export function scheduleTranscriptSkillScan(
	args: Pick<SkillScanTarget, "harness" | "agentId" | "expectedSessionId"> & { readonly transcriptPath: string },
): void {
	setImmediate(() => {
		void attemptAsync(async () => {
			try {
				await recordSkillsFromTranscript({ ...args, deadlineMs: 30_000 });
			} catch (error) {
				logger.warn("skills", "Background transcript skill scan failed", {
					agentId: args.agentId,
					sessionKey: args.expectedSessionId,
					reason: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		});
	});
}

export async function recordSkillsFromTranscript(
	args: SkillScanTarget & { readonly transcriptPath: string },
): Promise<void> {
	if (args.transcriptPath.trim().length === 0) return;
	await recordScan(args, args.transcriptPath, async (signal) => {
		const expectedBytes = (await attemptAsync(() => stat(args.transcriptPath)))?.size ?? null;
		return computeContent(
			{ op: "skills", path: args.transcriptPath, maxBytes: MAX_TRANSCRIPT_SCAN_BYTES, expectedBytes },
			signal,
		);
	});
}

export async function recordSkillsFromContent(
	args: SkillScanTarget & { readonly raw: string; readonly size: number; readonly source: string },
): Promise<void> {
	await recordScan(args, args.source, async (signal) =>
		args.size > MAX_TRANSCRIPT_SCAN_BYTES
			? { status: "skipped", reason: "oversized", size: args.size }
			: computeContent({ op: "skills-content", raw: args.raw }, signal),
	);
}

async function recordScan(
	args: SkillScanTarget,
	path: string,
	run: (signal: AbortSignal) => Promise<TranscriptSkillScan>,
): Promise<void> {
	const deadline = performance.now() + (args.deadlineMs ?? 30_000);
	const timeout = new AbortController();
	const timer = setTimeout(
		() => timeout.abort(new Error("Transcript skill scan deadline exceeded")),
		Math.max(0, deadline - performance.now()),
	);
	const signal = args.signal ? AbortSignal.any([args.signal, timeout.signal]) : timeout.signal;
	try {
		signal.throwIfAborted();
		if (!args.expectedSessionId.trim()) throw new Error("Transcript skill scan requires a session");
		const scanGeneration = await admitSkillScan(args.agentId, args.expectedSessionId, {
			signal,
			deadlineMs: deadline - performance.now(),
		});
		if (scanGeneration < 0) {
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
			if (args.expectedSessionId && rec.sessionId !== args.expectedSessionId) continue;
			batch.push({
				skillName: rec.skillName,
				agentId: args.agentId,
				source: "agent",
				latencyMs: rec.latencyMs,
				success: rec.success,
				harness: args.harness,
				sessionId: rec.sessionId || args.expectedSessionId,
				toolUseId: rec.toolUseId,
				cwd: rec.cwd,
				args: rec.args,
				origin: args.origin ?? "scan",
				createdAt: rec.createdAtMs > 0 ? new Date(rec.createdAtMs).toISOString() : undefined,
				captureJob: args.captureJob,
				scanGeneration,
			});
			if (batch.length === SKILL_INVOCATION_BATCH_SIZE) await flush();
		}
		if (batch.length) await flush();
	} finally {
		clearTimeout(timer);
	}
}
