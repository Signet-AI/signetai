import { z } from "zod";
import {
	type ClassificationRelabelGuard,
	type ClassificationRelabelMarker,
	dreamingCompartments,
	type ReaderInput,
	type ScopeSource,
} from "@signet/core-binding";
import { isolationPrincipal, type Principal } from "../../auth/principal";
import { hasDbAccessor } from "../../db/owner/accessor";
import type { DbOwnerRelabelState } from "../../db/owner/protocol";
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
export type RelabelCode = "classification_pending" | "classification_failed";

export interface RelabelRead {
	readonly memoryId?: string | null;
	readonly messages?: boolean;
	readonly messageId?: string;
}

export async function relabelMarker(
	reader: ReaderInput,
	read: RelabelRead = {},
	since: string | null = null,
): Promise<ClassificationRelabelMarker> {
	if (!hasDbAccessor()) return { marker: "", changed: false, unchanged: null };
	const { classificationCall } = await import("../../memory/classifications/classifications");
	const answer = await classificationCall({
		op: "classification.read",
		payload: {
			reader,
			read: {
				op: "settled",
				memoryId: read.memoryId ?? null,
				messages: read.messages ?? false,
				since,
				messageId: read.messageId ?? null,
			},
		},
	});
	if (answer.op !== "settled") throw new Error("classification_response_mismatch");
	return answer.result;
}

async function observedRelabelState(): Promise<DbOwnerRelabelState | null> {
	if (!hasDbAccessor()) return null;
	const [{ getDbAccessor }, { getDbOwnerForAccessor }] = await Promise.all([
		import("../../db/owner/accessor"),
		import("../../db/owner/runtime"),
	]);
	return (await getDbOwnerForAccessor(getDbAccessor())).relabelState?.() ?? null;
}

export async function relabelCheckpoint(reader: ReaderInput, read: RelabelRead = {}): Promise<string> {
	const state = await observedRelabelState();
	if (state && !state.unsettled) return state.marker;
	return (await relabelMarker(reader, read)).marker;
}

export async function relabeledSince(reader: ReaderInput, read: RelabelRead, marker: string): Promise<boolean> {
	if ((await observedRelabelState())?.marker === marker) return false;
	return (await relabelMarker(reader, read, marker)).changed;
}

export function relabelCode(error: unknown): RelabelCode | undefined {
	if (!(error instanceof Error)) return undefined;
	if (error.message === "classification_pending") return "classification_pending";
	return error.message === "classification_failed" ? "classification_failed" : undefined;
}

export interface RelabelWatch {
	readonly held: RelabelCode | undefined;
	readonly marker: string;
	readonly unchanged: ClassificationRelabelGuard | null;
	changed(): Promise<RelabelCode | undefined>;
}

export async function watchAgentRelabel(agentId: string, caller?: ReadScope): Promise<RelabelWatch> {
	const reach = { kind: "own" as const, agentId };
	const scope: ReadScope =
		caller?.source && "reader" in caller.source
			? { ...caller, reach }
			: {
					reach,
					compartments: [],
					projects: null,
					source: {
						reader: {
							principal: { kind: "local" },
							requestedReach: reach,
							projects: null,
							now: new Date().toISOString(),
						},
					},
				};
	return watchRelabel(scope);
}

export async function watchRelabel(scope: ReadScope, read: RelabelRead = {}): Promise<RelabelWatch> {
	if (!scope.source || !("reader" in scope.source))
		return { held: undefined, marker: "", unchanged: null, changed: async () => undefined };
	const reader = scopeReader(scope);
	const held = (error: unknown) => {
		const code = relabelCode(error);
		if (!code) throw error;
		return { marker: "", unchanged: null, code };
	};
	const look = async () => {
		if (read.messageId === undefined)
			return { marker: await relabelCheckpoint(reader, read), unchanged: null, code: undefined };
		return { ...(await relabelMarker(reader, read)), code: undefined };
	};
	const first = await look().catch(held);
	return {
		held: first.code,
		marker: first.marker,
		unchanged: first.unchanged,
		async changed() {
			if (first.code) return first.code;
			try {
				return (await relabeledSince(reader, read, first.marker)) ? "classification_pending" : undefined;
			} catch (error) {
				return held(error).code;
			}
		},
	};
}
