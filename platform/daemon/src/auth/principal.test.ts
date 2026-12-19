import { describe, expect, test } from "bun:test";
import { isolationPrincipal, legacyPrincipal, localPrincipal, rolePermissions, type Principal } from "./principal";

function userPrincipal(overrides: Partial<Principal> = {}): Principal {
	return {
		...localPrincipal(),
		kind: "user",
		userId: "u1",
		role: "member",
		permissions: rolePermissions("member"),
		credential: { kind: "session", id: "s1" },
		sessionId: "s1",
		groupIds: ["g1"],
		...overrides,
	};
}

describe("P: transport principal maps to one explicit generated principal", () => {
	test("local, host operator, legacy and user stay distinct", () => {
		expect(isolationPrincipal(localPrincipal())).toEqual({ kind: "local" });
		expect(isolationPrincipal({ ...localPrincipal(), osIdentity: { uid: 1000, username: "op" } })).toEqual({
			kind: "hostOperator",
			uid: 1000,
			username: "op",
		});
		expect(
			isolationPrincipal(
				legacyPrincipal({
					sub: "api-key:k1",
					role: "agent",
					scope: { agent: "a1", project: "p1" },
					permissions: ["recall"],
					iat: 0,
					exp: 0,
				}),
			),
		).toEqual({
			kind: "legacy",
			credential: { kind: "api_key", id: "k1" },
			role: "agent",
			permissions: ["recall"],
			boundAgentId: "a1",
			allowedProjects: ["p1"],
		});
		expect(isolationPrincipal(userPrincipal({ sourceKeyId: "k2", allowedProjects: [] }))).toEqual({
			kind: "user",
			userId: "u1",
			credential: { kind: "session", id: "s1" },
			role: "member",
			permissions: [...rolePermissions("member")],
			compliance: false,
			sessionId: "s1",
			sourceKeyId: "k2",
			boundAgentId: null,
			allowedProjects: [],
		});
	});
	test("group ids never travel: native core re-reads them", () => {
		expect(Object.keys(isolationPrincipal(userPrincipal()))).not.toContain("groupIds");
	});
	test("a user without an id or with a local credential is principal_required, never anonymous", () => {
		expect(() => isolationPrincipal(userPrincipal({ userId: null }))).toThrow("principal_required");
		expect(() => isolationPrincipal(userPrincipal({ credential: { kind: "local", id: "local" } }))).toThrow(
			"principal_required",
		);
		expect(() =>
			isolationPrincipal({
				...legacyPrincipal({ sub: "x", role: "agent", scope: {}, iat: 0, exp: 0 }),
				credential: { kind: "session", id: "s" },
			}),
		).toThrow("principal_required");
	});
});
