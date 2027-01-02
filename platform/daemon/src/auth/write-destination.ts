import { attempt } from "@signet/core";
import type { WriteDestination } from "@signet/core-binding";
import type { LogSubject } from "../runtime/logging/subject";
import { getDbAccessor } from "../db/owner/accessor";
import { DbOwnerError } from "../db/owner/errors";
import { getDbOwnerForAccessor } from "../db/owner/runtime";
import { IdentityError } from "./organization-store";
import { isolationPrincipal, type Principal } from "./principal";

const statuses = new Map<string, IdentityError["status"]>([
	["agent_required", 400],
	["invalid_cursor", 400],
	["principal_required", 401],
	["unauthorized", 401],
	["permission", 403],
	["not_owner", 403],
	["agent_binding_conflict", 403],
	["agent_not_permitted", 403],
	["org_policy", 403],
	["project_not_permitted", 403],
	["not_found", 404],
	["classification_pending", 503],
	["classification_failed", 503],
	["AUTHORITY_CHANGED", 409],
	["REQUEST_ID_CONFLICT", 409],
]);

export function classifyCoreIsolationError(error: unknown): IdentityError | undefined {
	if (!(error instanceof DbOwnerError) || typeof error.code !== "string") return undefined;
	const status = statuses.get(error.code);
	return status === undefined ? undefined : new IdentityError(status, error.code);
}

export function rethrowCoreIsolationError(error: unknown): void {
	if (classifyCoreIsolationError(error)) throw error;
}

export function isCredentialRefusal(error: unknown): boolean {
	const status = classifyCoreIsolationError(error)?.status;
	return status === 401 || status === 403;
}

export async function admitWriteDestination(
	principal: Principal,
	agentId: string,
	body: Readonly<Record<string, unknown>>,
	path: string,
	headerSession: string | undefined,
	routePattern?: string,
): Promise<LogSubject> {
	const destinations: WriteDestination[] = [];
	const add = (key: "sessionKey" | "sourceId", value: unknown) => {
		if (typeof value === "string" && value) destinations.push({ [key]: value });
	};
	add("sessionKey", headerSession);
	const provenance = typeof body.provenance === "object" && body.provenance !== null ? body.provenance : {};
	for (const item of [body, provenance]) {
		for (const key of ["sessionKey", "session_key", "sessionId", "session_id", "fromSessionKey"])
			add("sessionKey", Reflect.get(item, key));
		for (const key of ["sourceId", "source_id", "sourcePath", "source_path"]) add("sourceId", Reflect.get(item, key));
	}
	if (routePattern) {
		const index = routePattern.split("/").indexOf(":sourceId");
		const value = path.split("/")[index];
		if (value) {
			const decoded = attempt(() => decodeURIComponent(value));
			if (decoded === undefined) throw new IdentityError(400, "invalid_request");
			add("sourceId", decoded);
		}
	}
	const owner = await getDbOwnerForAccessor(getDbAccessor());
	try {
		return await owner.submit<LogSubject>(
			{
				kind: "classification",
				command: {
					op: "scope.resolveWrite",
					payload: {
						principal: isolationPrincipal(principal),
						agentId,
						destinations,
						now: new Date().toISOString(),
					},
				},
			},
			{
				operation: "scope.resolveWrite",
				lane: "read",
				workloadClass: "foreground",
				deadlineMs: 5000,
				estimatedWorkUnits: 1,
			},
		).result;
	} catch (error) {
		throw classifyCoreIsolationError(error) ?? error;
	}
}
