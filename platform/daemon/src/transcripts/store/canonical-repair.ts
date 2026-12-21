import { readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { attempt, attemptAsync, resolveWorkspaceLayout } from "@signet/core";
import { logger } from "../../runtime/logging/logger";
import { computeContent } from "../content/client";
import { canonicalTranscriptPath, sanitizeHarnessPath, withTranscriptFileLock } from "./jsonl";
import { type CanonicalRepairCounts, needsCanonicalRepair } from "./jsonl-repair";
import { canonicalRepairEvidencePath, type EvidenceRedaction } from "./repair-evidence";

const REPAIR_MARKER = ".canonical-transcript-repair-v1";
const MAX_HARNESS_DIRS = 1024;
const FILE_DEADLINE_MS = 10 * 60_000;

export type CanonicalRepairPass = "settled" | "completed" | "incomplete" | "stopped";

export async function purgeAgentCanonicalRepairEvidence(
	basePath: string,
	agentId: string,
	signal?: AbortSignal,
): Promise<EvidenceRedaction> {
	return computeContent({ op: "purge-repair-evidence", basePath, agentId }, signal);
}

export async function repairCanonicalTranscript(input: {
	readonly basePath: string;
	readonly harness: string;
	readonly signal?: AbortSignal;
}): Promise<CanonicalRepairCounts> {
	const path = canonicalTranscriptPath(input.basePath, input.harness);
	const scan = await computeContent({ op: "repair-canonical", path, write: false }, input.signal);
	if (!needsCanonicalRepair(scan)) return scan;
	const repaired = await withTranscriptFileLock(
		path,
		() =>
			withTranscriptFileLock(
				canonicalRepairEvidencePath(path),
				() => computeContent({ op: "repair-canonical", path, write: true }, input.signal),
				{ signal: input.signal },
			),
		{ signal: input.signal },
	);
	if (needsCanonicalRepair(repaired))
		logger.info("transcripts", "Repaired canonical transcript records", { harness: input.harness, path, ...repaired });
	return repaired;
}

export async function repairWorkspaceCanonicalTranscripts(
	basePath: string,
	signal: AbortSignal,
): Promise<CanonicalRepairPass> {
	const root = attempt(() => resolveWorkspaceLayout(basePath).transcripts);
	if (root === undefined) return incomplete(basePath, "workspace layout unreadable");
	const marker = join(root, REPAIR_MARKER);
	if ((await attemptAsync(() => stat(marker))) !== undefined) return "settled";
	const entries = await attemptAsync(() => readdir(root, { withFileTypes: true }));
	if (!entries) return "settled";
	const harnesses = entries
		.filter((entry) => entry.isDirectory() && sanitizeHarnessPath(entry.name) === entry.name)
		.map((entry) => entry.name)
		.sort();
	if (harnesses.length > MAX_HARNESS_DIRS)
		return incomplete(basePath, `${harnesses.length} harness directories exceed the limit of ${MAX_HARNESS_DIRS}`);
	const files: Array<{ readonly harness: string } & CanonicalRepairCounts> = [];
	let failed = 0;
	for (const harness of harnesses) {
		try {
			const counts = await repairCanonicalTranscript({
				basePath,
				harness,
				signal: AbortSignal.any([signal, AbortSignal.timeout(FILE_DEADLINE_MS)]),
			});
			if (counts.unrecoverable > 0)
				logger.warn("transcripts", "Canonical transcript has unrecoverable lines; left unchanged", {
					harness,
					path: canonicalTranscriptPath(basePath, harness),
					unrecoverable: counts.unrecoverable,
					firstLine: counts.firstUnrecoverableLine,
				});
			if (needsCanonicalRepair(counts) || counts.unrecoverable > 0) files.push({ harness, ...counts });
		} catch (error) {
			if (signal.aborted) return "stopped";
			failed++;
			logger.warn("transcripts", "Canonical transcript repair failed for harness", {
				harness,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (failed > 0) return incomplete(basePath, `${failed} harness file(s) failed`);
	const body = JSON.stringify({ completed_at: new Date().toISOString(), files });
	const written = await attemptAsync(() => writeFile(marker, body, "utf8").then(() => true));
	return written ? "completed" : incomplete(basePath, "repair marker could not be written");
}

function incomplete(basePath: string, reason: string): CanonicalRepairPass {
	logger.warn("transcripts", "Canonical transcript repair incomplete; retrying next start", { basePath, reason });
	return "incomplete";
}
