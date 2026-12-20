import type { IsolationPrincipal, ReaderInput } from "@signet/core-binding";
import { localPrincipal, rolePermissions, type Principal } from "../src/auth/principal";
import { getSyncDbAccessor } from "../legacy-sync/db-accessor-sync";
import type { ReadScope } from "../src/recall/scope/read-scope";

export function seedUserSession(
	userId: string,
	sessionId: string,
	role: "admin" | "operator" | "member" = "member",
): void {
	getSyncDbAccessor().withWriteTx((db) => {
		db.prepare("UPDATE organization SET claimed_at=COALESCE(claimed_at,'2020-01-01T00:00:00.000Z') WHERE id=1").run();
		db.prepare("INSERT OR IGNORE INTO users(id,username,display_name,role,status) VALUES(?,?,?,?,'active')").run(
			userId,
			userId,
			userId,
			role,
		);
		db.prepare(
			"INSERT OR IGNORE INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES(?,?,'browser','h','2099-01-01T00:00:00.000Z')",
		).run(sessionId, userId);
	});
}

export function memberPrincipal(userId: string): IsolationPrincipal {
	const session = `reader-${userId}`;
	seedUserSession(userId, session);
	return {
		kind: "user",
		userId,
		credential: { kind: "session", id: session },
		role: "member",
		permissions: ["remember", "recall", "modify", "forget", "documents"],
		compliance: false,
		sessionId: session,
		sourceKeyId: null,
		boundAgentId: null,
		allowedProjects: null,
	};
}

export function readerScope(scope: ReadScope, principal: IsolationPrincipal): ReadScope {
	return {
		...scope,
		source: {
			reader: {
				principal,
				requestedReach: scope.reach,
				projects: scope.projects === null ? null : [...scope.projects],
				now: new Date().toISOString(),
			},
		},
	};
}

export function localReaderScope(scope: ReadScope): ReadScope {
	return {
		...scope,
		source: {
			reader: {
				principal: { kind: "local" },
				requestedReach: scope.reach,
				projects: scope.projects === null ? null : [...scope.projects],
				now: new Date().toISOString(),
				...(scope.compartments === "all" ? {} : { restrictions: { compartments: [...scope.compartments] } }),
			},
		},
	};
}

export function legacyReader(reach: ReaderInput["requestedReach"], token = "reader"): ReaderInput {
	return {
		principal: {
			kind: "legacy",
			credential: { kind: "token", id: token },
			role: "member",
			permissions: ["recall"],
			boundAgentId: null,
			allowedProjects: null,
		},
		requestedReach: reach,
		projects: null,
		now: new Date().toISOString(),
	};
}

export function sessionPrincipal(userId: string): Principal {
	const session = `reader-${userId}`;
	seedUserSession(userId, session);
	return {
		...localPrincipal(),
		kind: "user",
		userId,
		role: "member",
		permissions: rolePermissions("member"),
		credential: { kind: "session", id: session },
	};
}
