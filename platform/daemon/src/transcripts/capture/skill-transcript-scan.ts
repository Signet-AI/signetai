import type { TranscriptSkillScan } from "../content/compute";
import { computeContent } from "../content/client";
import { CLIENT_TRANSCRIPT_MAX_BYTES, ClientTranscriptRefusedError } from "./client-file";
import { logger } from "../../runtime/logging/logger.js";
import { type CaptureJobRef, recordSkillInvocation } from "./skill-invocations";

export const MAX_TRANSCRIPT_SCAN_BYTES = 50 * 1024 * 1024;

interface SkillScanTarget {
	readonly harness: string;
	readonly agentId: string;
	readonly agentsDir: readonly string[];
	readonly origin?: string;
	readonly expectedSessionId?: string;
	readonly captureJob?: CaptureJobRef;
}

export async function recordSkillsFromTranscript(
	args: SkillScanTarget & { readonly transcriptPath: string },
): Promise<void> {
	if (args.transcriptPath.trim().length === 0) return;

	const expectedBytes = (await attemptAsync(() => stat(args.transcriptPath)))?.size ?? null;
	await recordScan(args, args.transcriptPath, () =>
		computeContent({
			op: "skills",
			path: args.transcriptPath,
			maxBytes: MAX_TRANSCRIPT_SCAN_BYTES,
			expectedBytes,
		}),
	);
}

export async function recordSkillsFromContent(
	args: SkillScanTarget & { readonly raw: string; readonly size: number; readonly source: string },
): Promise<void> {
	await recordScan(args, args.source, async () =>
		args.size > MAX_TRANSCRIPT_SCAN_BYTES
			? { status: "skipped", reason: "oversized", size: args.size }
			: computeContent({ op: "skills-content", raw: args.raw }),
	);
}

async function recordScan(args: SkillScanTarget, path: string, run: () => Promise<TranscriptSkillScan>): Promise<void> {
	let scan: TranscriptSkillScan;
	try {
		scan = await run();
	} catch (err) {
		logger.warn("skills", "Transcript skill scan failed (non-fatal)", err instanceof Error ? err : undefined);
		return;
	}
	if (scan.status === "skipped") {
		if (scan.reason === "not_file") logger.debug("skills", "Transcript scan skipped for non-file path", { path });
		else
			logger.warn("skills", "Transcript scan skipped for oversized file", {
				path,
				size: scan.size,
				maxSize: MAX_TRANSCRIPT_SCAN_BYTES,
			});
		else if (err instanceof ClientTranscriptRefusedError)
			logger.debug("skills", "Transcript scan skipped", { path: args.transcriptPath, code: err.code });
		else logger.warn("skills", "Transcript skill scan failed (non-fatal)", err instanceof Error ? err : undefined);
		return;
	}
	if (scan.status === "unreadable") {
		logger.debug("skills", "Transcript read failed (non-fatal)", { path, error: scan.error });
		return;
	}
	if (scan.status === "failed") {
		logger.warn("skills", "Transcript skill scan failed (non-fatal)", new Error(scan.error));
		return;
	}
	try {
		const { records, skipped } = scan;
		const origin = args.origin ?? "scan";

		let skippedSessionMismatch = 0;
		for (const rec of records) {
			if (args.expectedSessionId && rec.sessionId !== args.expectedSessionId) {
				skippedSessionMismatch++;
				continue;
			}
			recordSkillInvocation({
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
				origin,
				createdAt: rec.createdAtMs > 0 ? new Date(rec.createdAtMs).toISOString() : undefined,
				captureJob: args.captureJob,
			});
		}

		logger.debug("skills", "Transcript skill scan complete", {
			path,
			records: records.length - skippedSessionMismatch,
			skipped,
			skippedSessionMismatch,
		});
	} catch (err) {
		logger.warn("skills", "Transcript skill scan failed (non-fatal)", err instanceof Error ? err : undefined);
	}
}
