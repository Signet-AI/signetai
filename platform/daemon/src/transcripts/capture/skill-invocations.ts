import { getDbAccessor } from "../../db/owner/accessor.js";
import { countChanges } from "../../db/owner/helpers.js";
import { logger } from "../../runtime/logging/logger.js";

export type SkillInvocationSource = "agent" | "api";

export interface SkillInvocationRecord {
	readonly skillName: string;
	readonly agentId: string;
	readonly source: SkillInvocationSource;
	readonly latencyMs: number;
	readonly success: boolean;
	readonly errorText?: string;
	readonly harness?: string;
	readonly sessionId?: string;
	readonly toolUseId?: string;
	readonly cwd?: string;
	readonly origin?: string;
	readonly args?: string;
	readonly createdAt?: string;
	readonly captureJob?: CaptureJobRef;
}

function optionalText(value: string | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function normalizeSkillName(value: string): string {
	return value.trim().toLowerCase();
}

function clampLatency(value: number): number {
	if (!Number.isFinite(value) || value < 0) return 0;
	return Math.round(value);
}

export function recordSkillInvocation(record: SkillInvocationRecord): boolean {
	const skill = normalizeSkillName(record.skillName);
	if (skill.length === 0) return false;
	if (record.agentId.trim().length === 0) return false;

	const now = optionalText(record.createdAt) ?? new Date().toISOString();
	const id = crypto.randomUUID();
	const latency = clampLatency(record.latencyMs);
	let changed = 0;

	try {
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
		getDbAccessor().withWriteTx((db: import("../../db/owner/accessor").WriteDb) => {
			db.prepare(
				`INSERT OR IGNORE INTO skill_invocations
					 (id, skill_name, agent_id, source, latency_ms, success, error_text, created_at,
					  harness, session_id, tool_use_id, cwd, origin, args)
					 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
					 WHERE EXISTS (SELECT 1 FROM agents WHERE id = ?3 AND archived_at IS NULL)
					   AND (?15 IS NULL OR EXISTS (SELECT 1 FROM transcript_capture_jobs WHERE id = ?15 AND agent_id = ?3 AND created_at = ?16))`,
			).run(
				id,
				skill,
				record.agentId,
				record.source,
				latency,
				record.success ? 1 : 0,
				record.errorText ?? null,
				now,
				optionalText(record.harness),
				optionalText(record.sessionId),
				optionalText(record.toolUseId),
				optionalText(record.cwd),
				optionalText(record.origin),
				optionalText(record.args),
				record.captureJob?.id ?? null,
				record.captureJob?.createdAt ?? null,
			);
			changed = countChanges(db.prepare("SELECT changes() AS changes").get());
			if (changed > 0) {
				db.prepare(
					`UPDATE skill_meta
					 SET use_count = COALESCE(use_count, 0) + 1,
					     last_used_at = CASE WHEN julianday(last_used_at) >= julianday(?) THEN last_used_at ELSE ? END,
					     updated_at = ?
					 WHERE agent_id = ?
					   AND entity_id IN (
						   SELECT id FROM entities
						   WHERE agent_id = ? AND lower(name) = ?
					   )`,
				).run(now, now, now, record.agentId, record.agentId, skill);
			}
		}, "transcripts/capture/skill-invocations.ts:50");
	} catch (err) {
		logger.warn("skills", "Failed to record skill invocation", err instanceof Error ? err : undefined);
		throw err;
	}
	return changed > 0;
}

export type CaptureJobRef = { readonly id: string; readonly createdAt: string };
