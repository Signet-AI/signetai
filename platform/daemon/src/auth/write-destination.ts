import { attempt } from "@signet/core";
import type { WriteDestination } from "@signet/core-binding";
import type { LogSubject } from "../runtime/logging/subject";
import { getDbAccessor } from "../db/owner/accessor";
import { getDbOwnerForAccessor } from "../db/owner/runtime";
import { IdentityError } from "./organization-store";
import { isolationPrincipal, type Principal } from "./principal";

const statuses: Readonly<Record<string, 400 | 401 | 403 | 404>> = {
	agent_required: 400,
	principal_required: 401,
	unauthorized: 401,
	not_found: 404,
};
const reasons = new Set([
	"agent_required",
	"principal_required",
	"unauthorized",
	"permission",
	"not_found",
	"agent_binding_conflict",
	"agent_not_permitted",
	"org_policy",
	"project_not_permitted",
]);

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
		const reason = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
		if (typeof reason === "string" && reasons.has(reason)) throw new IdentityError(statuses[reason] ?? 403, reason);
		throw error;
	}
}
