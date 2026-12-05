import { logger } from "../runtime/logging/logger";
import type { AuthMode, Permission, PolicyDecision, TokenClaims, TokenRole, TokenScope } from "./types";

const warnedEmptyScope = new Set<string>();

const PERMISSION_MATRIX: Readonly<Record<TokenRole, readonly Permission[]>> = {
	admin: [
		"remember",
		"recall",
		"modify",
		"forget",
		"recover",
		"admin",
		"documents",
		"connectors",
		"diagnostics",
		"analytics",
		"audit",
	],
	operator: [
		"remember",
		"recall",
		"modify",
		"forget",
		"recover",
		"documents",
		"connectors",
		"diagnostics",
		"analytics",
	],
	member: ["remember", "recall", "modify", "forget", "recover", "documents"],
	agent: ["remember", "recall", "modify", "forget", "recover", "documents"],
	readonly: ["recall"],
};

const permissionSets = new Map<TokenRole, ReadonlySet<Permission>>(
	Object.entries(PERMISSION_MATRIX).map(([role, perms]) => [role as TokenRole, new Set(perms)]),
);

export function checkPermission(
	claims: TokenClaims | null,
	permission: Permission,
	authMode: AuthMode,
): PolicyDecision {
	if (authMode === "local") {
		return { allowed: true };
	}

	if (!claims) {
		return { allowed: false, reason: "authentication required" };
	}

	const allowed = permissionSets.get(claims.role);
	if (!allowed || !allowed.has(permission)) {
		return {
			allowed: false,
			reason: `role '${claims.role}' lacks '${permission}' permission`,
		};
	}

	if (claims.permissions && !claims.permissions.includes(permission)) {
		return {
			allowed: false,
			reason: `credential lacks '${permission}' permission`,
		};
	}

	return { allowed: true };
}

export function checkScope(claims: TokenClaims | null, target: TokenScope, authMode: AuthMode): PolicyDecision {
	if (authMode === "local") {
		return { allowed: true };
	}

	if (!claims) {
		return { allowed: false, reason: "authentication required" };
	}
	if (claims.role === "admin") {
		return { allowed: true };
	}
	const scope = claims.scope;
	if (!scope.project && !scope.agent && !scope.user) {
		if (!warnedEmptyScope.has(claims.sub)) {
			warnedEmptyScope.add(claims.sub);
			logger.warn(
				"daemon",
				"DEPRECATION: non-admin token has empty scope — will be denied in a future release. Issue tokens with explicit scope fields.",
				{
					sub: claims.sub,
					role: claims.role,
				},
			);
		}
		return { allowed: true };
	}

	if (scope.project && target.project && scope.project !== target.project) {
		return {
			allowed: false,
			reason: `scope restricted to project '${scope.project}'`,
		};
	}

	if (scope.agent && target.agent && scope.agent !== target.agent) {
		return {
			allowed: false,
			reason: `scope restricted to agent '${scope.agent}'`,
		};
	}

	if (scope.user && target.user && scope.user !== target.user) {
		return {
			allowed: false,
			reason: `scope restricted to user '${scope.user}'`,
		};
	}

	return { allowed: true };
}

export { PERMISSION_MATRIX };
