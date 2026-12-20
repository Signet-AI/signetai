import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreCall, open } from "@signet/core-binding";
import { IdentityError, type SessionRow, sourceSessionBinding } from "./organization-store";

const now = "2026-12-19T12:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "session-binding-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function session(permissionCeiling: string): SessionRow {
	return {
		id: "s-ceiling",
		user_id: "u1",
		kind: "browser",
		device_id: null,
		token_hash: "h",
		access_expires_at: "2027-06-01T00:00:00.000Z",
		refresh_hash: null,
		refresh_retry_json: "[]",
		refresh_expires_at: null,
		source_key_id: null,
		source_key_ceiling_json: null,
		permission_ceiling_json: permissionCeiling,
		csrf_hash: null,
		created_at: now,
		last_used_at: null,
		revoked_at: null,
		revoked_reason: null,
	};
}

function minted(raw: string): "accepted" | "invalid_credential" {
	try {
		sourceSessionBinding(session(raw));
		return "accepted";
	} catch (error) {
		if (error instanceof IdentityError) return "invalid_credential";
		throw error;
	}
}

function resolved(raw: string): "accepted" | "invalid_credential" {
	const handle = open(join(root, `${crypto.randomUUID()}.db`), { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(
			"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES('u1','u1','u1','member',0,'active')",
		).run();
		db.prepare(
			"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,permission_ceiling_json) VALUES('s-ceiling','u1','browser','h','2027-06-01T00:00:00.000Z',?)",
		).run(raw);
		const outcome = coreCall<Record<string, unknown>>(db, "isolation.session_limits", { sessionId: "s-ceiling", now });
		return "limits" in outcome ? "accepted" : "invalid_credential";
	} finally {
		handle.close();
	}
}

const ceiling = (fields: string) => `{"permissions":["recall"],"agentId":"agent-a","projects":null${fields}}`;

describe("a stored session ceiling has one definition", () => {
	for (const [name, raw, expected] of [
		["no expiry", ceiling(""), "accepted"],
		["a fractional UTC expiry", ceiling(',"expiresAt":"2027-06-01T00:00:00.123Z"'), "accepted"],
		["a null expiry", ceiling(',"expiresAt":null'), "invalid_credential"],
		["a space-separated expiry", ceiling(',"expiresAt":"2027-06-01 00:00:00Z"'), "invalid_credential"],
		["a leap-second expiry", ceiling(',"expiresAt":"2027-06-01T23:59:60Z"'), "invalid_credential"],
		["an expiry without seconds", ceiling(',"expiresAt":"2027-06-01T00:00Z"'), "invalid_credential"],
		["an expiry with an offset", ceiling(',"expiresAt":"2027-06-01T00:00:00+00:00"'), "invalid_credential"],
		[
			"a duplicate agent binding",
			'{"permissions":["recall"],"agentId":"agent-a","agentId":"agent-b","projects":null}',
			"invalid_credential",
		],
		[
			"an agent id of 150 astral characters",
			JSON.stringify({ permissions: ["recall"], agentId: "\u{1F600}".repeat(150), projects: null }),
			"accepted",
		],
		[
			"an agent id of 201 characters",
			JSON.stringify({ permissions: ["recall"], agentId: "a".repeat(201), projects: null }),
			"invalid_credential",
		],
	] as const)
		test(`${name}: minting and resolution agree`, () => {
			expect({ minted: minted(raw), resolved: resolved(raw) }).toEqual({ minted: expected, resolved: expected });
		});
});
