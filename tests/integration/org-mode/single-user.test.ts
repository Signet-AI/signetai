import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { OrgDaemon } from "./daemon";
import { browser, type Credential, id, record, request, success, text } from "./http";
import { claimSolo } from "./remote-fixture";

async function solo(daemon: OrgDaemon, credential: Credential): Promise<boolean> {
	const who = success(await request(daemon.origin, "/api/auth/whoami", credential), "GET /api/auth/whoami");
	return record(who.organization).solo === true;
}

test("single-user presentation follows invites, joins and removals", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const { admin } = await claimSolo(daemon);
		expect(await solo(daemon, admin)).toBe(true);
		const invite = record(
			success(
				await request(daemon.origin, "/api/org/invites", admin, "POST", { role: "member", groupIds: [] }),
				"invite",
			),
		);
		expect(await solo(daemon, admin)).toBe(false);
		const invites = success(await request(daemon.origin, "/api/org/invites", admin), "list invites");
		const pending = (Array.isArray(invites.invites) ? invites.invites : []).map(record);
		expect(pending.length).toBe(1);
		success(await request(daemon.origin, `/api/org/invites/${id(pending[0])}`, admin, "DELETE"), "revoke invite");
		expect(await solo(daemon, admin)).toBe(true);

		const second = record(
			success(
				await request(daemon.origin, "/api/org/invites", admin, "POST", { role: "member", groupIds: [] }),
				"invite",
			),
		);
		const token = new URL(text(second.inviteUrl), daemon.origin).pathname.split("/").filter(Boolean).at(-1);
		const accepted = await request(daemon.origin, "/api/auth/invites/accept", {}, "POST", {
			token,
			username: "partner",
			displayName: "Partner",
			password: randomBytes(24).toString("base64url"),
		});
		success(accepted, "accept invite");
		expect(await solo(daemon, admin)).toBe(false);
		expect(await solo(daemon, browser(accepted))).toBe(false);
		success(
			await request(daemon.origin, `/api/org/users/${id(record(accepted.body).user)}/deactivate`, admin, "POST", {
				mode: "keep",
				dryRun: false,
			}),
			"deactivate partner",
		);
		expect(await solo(daemon, admin)).toBe(true);
		expect(text(invite.inviteUrl)).toContain("/auth/invite/");
	} finally {
		await daemon.dispose();
	}
}, 60_000);
