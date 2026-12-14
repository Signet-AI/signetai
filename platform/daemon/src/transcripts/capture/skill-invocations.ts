import { dbOwnerCaptureTransition, getDbOwner } from "../../db/owner/runtime";
import type { DbOwnerSqlOptions } from "../../db/owner/runtime";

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
	readonly scanGeneration?: number;
}

export function normalizeSkillName(value: string): string {
	return value.trim().toLowerCase();
}

export const SKILL_INVOCATION_BATCH_SIZE = 64;

export async function recordSkillInvocations(
	records: readonly SkillInvocationRecord[],
	options: Pick<DbOwnerSqlOptions, "deadlineMs" | "signal"> = {},
): Promise<number> {
	return dbOwnerCaptureTransition(
		await getDbOwner(),
		{ action: "record-skills", records },
		{
			...options,
			operation: "transcript-capture.record-skills",
		},
	);
}

export async function admitSkillScan(
	agentId: string,
	sessionId: string,
	options: Pick<DbOwnerSqlOptions, "deadlineMs" | "signal">,
	startedAt?: string,
): Promise<number> {
	return dbOwnerCaptureTransition(
		await getDbOwner(),
		{ action: "skill-scan-generation", agentId, sessionId, startedAt },
		{ ...options, operation: "transcript-capture.skill-scan-generation" },
	);
}

export async function recordSkillInvocation(record: SkillInvocationRecord): Promise<boolean> {
	return (await recordSkillInvocations([record])) > 0;
}

export async function reportSkillInvocation(
	record: SkillInvocationRecord,
): Promise<"inserted" | "duplicate" | "agent-unavailable"> {
	const result = await dbOwnerCaptureTransition(
		await getDbOwner(),
		{ action: "report-skill", record },
		{ operation: "transcript-capture.report-skill" },
	);
	if (result < 0) return "agent-unavailable";
	return result > 0 ? "inserted" : "duplicate";
}

export type CaptureJobRef = { readonly id: string; readonly lifecycleToken: string };
