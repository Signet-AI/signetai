import { hasDbAccessor } from "../../db/owner/accessor";
import { logger } from "../../runtime/logging/logger";
import { writeMemoryHead } from "../../dreaming/head/head";
import {
	NOISE_PURGE_REASON,
	purgeCanonicalNoiseSessionsOnce,
	renderMemoryProjection,
} from "../../sources/lifecycle/memory-lineage";

export interface SynthesisRequest {
	trigger: "scheduled" | "manual";
}

export interface SynthesisResponse {
	harness: string;
	model: string;
	prompt: string;
	fileCount: number;
	indexBlock?: string;
}

export function writeMemoryMd(
	content: string,
	opts?: {
		readonly agentId?: string;
		readonly owner?: string;
	},
): { ok: true } | { ok: false; error: string; code?: "busy" | "invalid" | "unavailable" } {
	const result = writeMemoryHead(content, opts);
	if (result.ok) return { ok: true };
	logger.error("hooks", result.error, undefined, {
		agentId: opts?.agentId ?? "default",
		owner: opts?.owner,
	});
	return { ok: false, error: result.error, ...(result.code ? { code: result.code } : {}) };
}

export async function handleSynthesisRequest(
	req: SynthesisRequest,
	opts?: { maxTokens?: number; sinceTimestamp?: number; agentId?: string },
): Promise<SynthesisResponse> {
	logger.info("hooks", "Synthesis request", { trigger: req.trigger });

	const agentId = opts?.agentId ?? "default";
	if (hasDbAccessor()) {
		await purgeCanonicalNoiseSessionsOnce(agentId, NOISE_PURGE_REASON);
	}
	const rendered = await renderMemoryProjection(agentId);
	return {
		harness: "daemon",
		model: "projection",
		prompt: rendered.content,
		fileCount: rendered.fileCount,
		indexBlock: rendered.indexBlock,
	};
}
