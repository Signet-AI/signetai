import { isolationPolicy, type IsolationPrincipal } from "@signet/core-binding";
import type { WriteAuthor } from "./audit-owner";
import type { Permission, TokenClaims, TokenRole } from "./types";
import { PERMISSIONS } from "./types";

export type PrincipalKind = "local" | "user" | "legacy";
export interface Principal {
	readonly kind: PrincipalKind;
	readonly userId: string | null;
	readonly legacyAuthorUserId?: string;
	readonly role: TokenRole;
	readonly permissions: ReadonlySet<Permission>;
	readonly compliance: boolean;
	readonly groupIds: readonly string[];
	readonly credential: { readonly kind: "local" | "session" | "api_key" | "token"; readonly id: string };
	readonly sessionId: string | null;
	readonly sourceKeyId?: string;
	readonly osIdentity?: { readonly uid: number; readonly username: string };
	readonly deviceId: string | null;
	readonly harness: string | null;
	readonly boundAgentId: string | null;
	readonly allowedProjects: readonly string[] | null;
}

export function rolePermissions(role: TokenRole, compliance = false): ReadonlySet<Permission> {
	return new Set(isolationPolicy({ op: "rolePermissions", role, compliance }));
}

export function localPrincipal(): Principal {
	return {
		kind: "local",
		userId: null,
		role: "admin",
		permissions: new Set(PERMISSIONS),
		compliance: false,
		groupIds: [],
		credential: { kind: "local", id: "local" },
		sessionId: null,
		deviceId: null,
		harness: null,
		boundAgentId: null,
		allowedProjects: null,
	};
}

export function legacyPrincipal(claims: TokenClaims): Principal {
	return {
		kind: "legacy",
		userId: null,
		legacyAuthorUserId: claims.scope.user,
		role: claims.role,
		permissions: new Set(
			[...rolePermissions(claims.role)].filter((p) => !claims.permissions || claims.permissions.includes(p)),
		),
		compliance: false,
		groupIds: [],
		credential: {
			kind: claims.sub.startsWith("api-key:") ? "api_key" : "token",
			id: claims.sub.replace(/^api-key:/, ""),
		},
		sessionId: null,
		deviceId: null,
		harness: null,
		boundAgentId: claims.scope.agent ?? null,
		allowedProjects: claims.scope.project ? [claims.scope.project] : null,
	};
}

export function legacyAuthor(p: Principal): WriteAuthor {
	return { userId: p.legacyAuthorUserId ?? null, credential: `${p.credential.kind}:${p.credential.id}` };
}

export function unrestrictedAdministratorSession(p: Principal): boolean {
	return (
		p.kind === "user" &&
		p.role === "admin" &&
		p.permissions.has("admin") &&
		p.credential.kind === "session" &&
		!p.sourceKeyId &&
		p.boundAgentId === null &&
		p.allowedProjects === null
	);
}

export function isolationPrincipal(p: Principal): IsolationPrincipal {
	const permissions = [...p.permissions];
	const allowedProjects = p.allowedProjects === null ? null : [...p.allowedProjects];
	if (p.osIdentity) return { kind: "hostOperator", uid: p.osIdentity.uid, username: p.osIdentity.username };
	if (p.kind === "local") return { kind: "local" };
	const credential = p.credential;
	if (p.kind === "legacy") {
		if (credential.kind !== "api_key" && credential.kind !== "token") throw new Error("principal_required");
		return {
			kind: "legacy",
			credential: { kind: credential.kind, id: credential.id },
			role: p.role,
			permissions,
			boundAgentId: p.boundAgentId,
			allowedProjects,
			...(credential.kind === "token" && p.legacyAuthorUserId !== undefined
				? { authorUserId: p.legacyAuthorUserId }
				: {}),
		};
	}
	if (p.userId === null || (credential.kind !== "session" && credential.kind !== "api_key"))
		throw new Error("principal_required");
	return {
		kind: "user",
		userId: p.userId,
		credential: { kind: credential.kind, id: credential.id },
		role: p.role,
		permissions,
		compliance: p.compliance,
		sessionId: p.sessionId,
		sourceKeyId: p.sourceKeyId ?? null,
		boundAgentId: p.boundAgentId,
		allowedProjects,
	};
}
