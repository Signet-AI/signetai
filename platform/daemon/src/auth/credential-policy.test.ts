import { describe, expect, test } from "bun:test";
import { isolationPolicy, type PolicyApiKey, type PolicyClaims, type PolicyDecisionResult } from "@signet/core-binding";
import type { AuthMode } from "./types";

interface Cell {
	readonly mode: AuthMode;
	readonly claimed?: boolean;
	readonly loopback?: boolean;
	readonly deadline?: string;
}

const now = "2026-12-19T12:00:00.000Z";

function admit(cell: Cell, claims: PolicyClaims | null, key: PolicyApiKey | null) {
	return isolationPolicy({
		op: "admitCredential",
		mode: cell.mode,
		organizationClaimed: cell.claimed ?? false,
		legacyKeyDeadline: cell.deadline ?? null,
		loopback: cell.loopback ?? false,
		now,
		claims,
		key,
	});
}

describe("E: legacy empty-scope credential matrix (§11.1)", () => {
	const admin: PolicyClaims = { role: "admin", scope: {} };
	const scoped: PolicyClaims = { role: "agent", scope: { agent: "a1" } };
	const empty: PolicyClaims = { role: "agent", scope: {} };
	const legacyKey: PolicyApiKey = { legacy: true, userBound: false };
	const modernKey: PolicyApiKey = { legacy: false, userBound: false };
	const allowed: PolicyDecisionResult = { allowed: true };
	const warned: PolicyDecisionResult = { allowed: true, emptyScope: true };
	const denied = (reason: string): PolicyDecisionResult => ({ allowed: false, reason });
	const cells: readonly [string, Cell, PolicyClaims | null, PolicyApiKey | null, PolicyDecisionResult][] = [
		["admin token, local", { mode: "local" }, admin, null, allowed],
		["admin token, hybrid", { mode: "hybrid" }, admin, null, allowed],
		["admin token, team unclaimed", { mode: "team" }, admin, null, allowed],
		["admin token, team claimed", { mode: "team", claimed: true }, admin, null, denied("legacy_token")],
		["scoped non-admin, local", { mode: "local" }, scoped, null, allowed],
		["scoped non-admin, hybrid", { mode: "hybrid" }, scoped, null, allowed],
		["scoped non-admin, team unclaimed", { mode: "team" }, scoped, null, allowed],
		["empty legacy key, local", { mode: "local" }, empty, legacyKey, allowed],
		["empty legacy key, hybrid", { mode: "hybrid" }, empty, legacyKey, warned],
		["empty legacy key, team unclaimed", { mode: "team" }, empty, legacyKey, allowed],
		[
			"empty legacy key, team claimed before deadline",
			{ mode: "team", claimed: true, deadline: "2027-01-01T00:00:00.000Z" },
			empty,
			legacyKey,
			allowed,
		],
		["empty legacy key, team claimed without deadline", { mode: "team", claimed: true }, empty, legacyKey, allowed],
		[
			"empty legacy key, team claimed after deadline",
			{ mode: "team", claimed: true, deadline: "2026-01-01T00:00:00.000Z" },
			empty,
			legacyKey,
			denied("legacy_key_expired"),
		],
		["empty non-legacy key, local", { mode: "local" }, empty, modernKey, allowed],
		["empty non-legacy key, hybrid", { mode: "hybrid" }, empty, modernKey, warned],
		["empty non-legacy key, team unclaimed", { mode: "team" }, empty, modernKey, denied("empty_scope")],
		["empty non-legacy key, team claimed", { mode: "team", claimed: true }, empty, modernKey, denied("empty_scope")],
		["empty non-legacy JWT, team unclaimed", { mode: "team" }, empty, null, denied("empty_scope")],
		[
			"user-bound key, team claimed",
			{ mode: "team", claimed: true },
			empty,
			{ legacy: false, userBound: true },
			allowed,
		],
		["no token, local", { mode: "local" }, null, null, allowed],
		["no token, hybrid loopback", { mode: "hybrid", loopback: true }, null, null, allowed],
		["no token, hybrid remote", { mode: "hybrid" }, null, null, denied("authentication required")],
		["no token, team", { mode: "team" }, null, null, denied("authentication required")],
		["unverified token, team claimed", { mode: "team", claimed: true }, null, null, denied("legacy_token")],
	];
	for (const [name, cell, claims, key, expected] of cells)
		test(name, () => {
			expect(admit(cell, claims, key)).toEqual(expected);
		});
	test("hybrid empty-scope admission matches the scope check", () => {
		expect(admit({ mode: "hybrid" }, empty, legacyKey)).toEqual(
			isolationPolicy({ op: "checkScope", claims: empty, target: {}, mode: "hybrid" }),
		);
	});
});
