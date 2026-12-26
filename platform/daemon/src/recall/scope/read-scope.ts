import { z } from "zod";
import { dreamingCompartments, type ReaderInput, type ScopeSource } from "@signet/core-binding";
import { isolationPrincipal, type Principal } from "../../auth/principal";
import { hasDbAccessor } from "../../db/owner/accessor";
export const readVisibilitySchema = z.object({
	organizationMode: z.boolean().optional(),
	compartments: z.union([z.literal("all"), z.array(z.number().int().positive())]),
	inFlightUserId: z.string().min(1).optional(),
});
export type ReadVisibility = z.infer<typeof readVisibilitySchema>;

export interface AudienceSubject {
	readonly userId: string | null;
	readonly groupIds: readonly string[];
	readonly local: boolean;
	readonly hostOperator?: boolean;
}
export function audienceSubjectFromPrincipal(
	principal: Pick<Principal, "kind" | "userId" | "groupIds" | "osIdentity">,
): AudienceSubject {
	return {
		userId: principal.userId,
		groupIds: principal.groupIds,
		local: principal.kind === "local" && !principal.osIdentity,
		hostOperator: principal.osIdentity !== undefined,
	};
}
export { inFlightClassificationSql, localAllReadScope, readScopeSql, requireReadScope } from "@signet/core";
export type { AgentReach, ReadScope } from "@signet/core";
import type { AgentReach, ReadScope } from "@signet/core";

function localReader(principal: Principal): boolean {
	return principal.kind === "local" && !principal.osIdentity;
}
export async function readableCompartments(principal: Principal): Promise<"all" | readonly number[]> {
	if (localReader(principal)) return "all";
	const { classificationCall, classificationRead } = await import("../../memory/classifications/classifications");
	const response = await classificationCall(classificationRead(isolationPrincipal(principal), { op: "readable" }));
	if (response.op !== "readable") throw new Error("classification_response_mismatch");
	return response.result;
}
export async function resolveReadScope(
	input: { readonly reach: AgentReach; readonly projects: readonly string[] | null },
	principal: Principal,
): Promise<ReadScope> {
	if (!localReader(principal) && !principal.userId && !principal.osIdentity) throw new Error("unauthorized");
	const reader: ReaderInput = {
		principal: isolationPrincipal(principal),
		requestedReach: input.reach,
		projects: input.projects === null ? null : [...input.projects],
		now: new Date().toISOString(),
	};
	const scope = { reach: input.reach, projects: input.projects, source: { reader } };
	if (localReader(principal)) return { ...scope, compartments: "all" };
	const { classificationCall } = await import("../../memory/classifications/classifications");
	const response = await classificationCall({
		op: "classification.read",
		payload: { reader, read: { op: "visibility" } },
	});
	if (response.op !== "visibility") throw new Error("classification_response_mismatch");
	return { ...scope, ...readVisibilitySchema.parse(response.result) };
}
export function dreamingReadScope(db: object, agentId: string, compartmentId: number | null): ReadScope {
	return {
		reach: { kind: "own", agentId },
		compartments: dreamingCompartments(db, agentId, compartmentId),
		projects: null,
		source: { dreaming: { agentId, compartmentId } },
	};
}
export function scopeSource(scope: ReadScope): ScopeSource {
	if (!scope.source) throw new Error("principal_required");
	return scope.source;
}
export function scopeReader(scope: ReadScope): ReaderInput {
	const source = scopeSource(scope);
	if (!("reader" in source)) throw new Error("principal_required");
	return {
		...source.reader,
		requestedReach: scope.reach,
		projects: scope.projects === null ? null : [...scope.projects],
	};
}
export async function assertRelabelSettled(reader: ReaderInput): Promise<void> {
	if (!hasDbAccessor()) return;
	const { classificationCall } = await import("../../memory/classifications/classifications");
	await classificationCall({ op: "classification.read", payload: { reader, read: { op: "settled", messages: false } } });
}
export async function relabelPending(scope: ReadScope): Promise<boolean> {
	if (!scope.source || !("reader" in scope.source)) return false;
	try {
		await assertRelabelSettled(scopeReader(scope));
		return false;
	} catch (error) {
		if (error instanceof Error && error.message === "classification_pending") return true;
		throw error;
	}
}
